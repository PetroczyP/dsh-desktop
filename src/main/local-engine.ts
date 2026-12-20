import { spawn as nodeSpawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { basename, dirname } from 'node:path'
import type { ProfileRow } from './harness-profile'

/**
 * A model server on this machine that the harness's default model answers
 * from, and that something has to start.
 *
 * The harness treats a local server as any other endpoint: when nothing is
 * listening it reports the failed request, which reads as a network fault
 * and says nothing about the cause — that the server was never started. The
 * app can know the cause, because it can read where the default model points
 * and ask that port whether anyone is home. So it does: it starts the engine
 * at launch when it is down, and says so in its own words when it cannot be
 * reached.
 *
 * It starts the engine only through a launcher command, never by running a
 * server binary itself. A launcher owns what this app cannot: which weights,
 * which flags, a record of the instance it started, and the rule for who may
 * reuse it. An engine started around it is one the launcher's other users
 * would then refuse to share.
 */

/** The port `claude-local` serves its engine on. */
export const DEFAULT_ENGINE_PORT = 8080

/** The launcher that starts that engine and returns once it answers. */
export const DEFAULT_ENGINE_LAUNCHER = 'claude-local'

/** Its arguments: verify the weights, start the engine, warm it, leave it running. */
export const DEFAULT_ENGINE_ARGS: readonly string[] = ['models']

/** How often the engine is asked whether it is still there. */
export const ENGINE_POLL_MS = 5000

/** How long one health request may take before it counts as unanswered. */
export const ENGINE_PROBE_TIMEOUT_MS = 3000

/** The `localEngine` section of `desktop.json`, with its defaults applied. */
export interface LocalEngineConfig {
  /** The command that starts the engine and exits once it answers. */
  launcher: string
  /** Arguments for that command. */
  args: string[]
  /** The loopback port a provider must point at to count as this engine. */
  port: number
  /** Whether a launch of this app starts the engine when it is down. */
  autoStart: boolean
}

/**
 * Apply the defaults to a stored `localEngine` section.
 * @param stored - the section as `desktop.json` holds it, if at all.
 * @returns the full configuration.
 */
export function localEngineConfig(stored: Partial<LocalEngineConfig> | undefined): LocalEngineConfig {
  return {
    launcher: stored?.launcher ?? DEFAULT_ENGINE_LAUNCHER,
    args: stored?.args ?? [...DEFAULT_ENGINE_ARGS],
    port: stored?.port ?? DEFAULT_ENGINE_PORT,
    autoStart: stored?.autoStart ?? true,
  }
}

/**
 * Whether a launcher command is really the server binary itself.
 *
 * `llama-server` runs in the foreground until it is killed, so as a launcher
 * it would never report the engine ready — and an engine started that way is
 * the one thing the launcher model exists to prevent.
 * @param command - a configured launcher command or path.
 * @returns true when the command names a llama.cpp server binary.
 */
export function isServerBinary(command: string): boolean {
  return /^llama-server(\.exe)?$/i.test(basename(command))
}

/** The engine the harness's default model answers from. */
export interface EngineTarget {
  /** The provider route the default model is on. */
  provider: string
  /** The default model's id. */
  model: string
  /** What the harness calls that model: its display name, or its id. */
  label: string
  /** The loopback host the provider points at. */
  host: string
  /** The port the provider points at. */
  port: number
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

/**
 * Find the local engine the default model depends on, if it depends on one.
 *
 * The default model is the `agent-default-model` row's; its provider's
 * endpoint is that provider's `baseURL` under `llm-pi-ai`. Later rows win, as
 * they do for the harness. The answer is an engine only when the endpoint is
 * a loopback address on the engine's port — a provider somewhere else is not
 * this app's to start, and one on another local port is some other server.
 * @param rows - the harness profile's config rows, in document order.
 * @param port - the port that marks the engine.
 * @returns the engine, or undefined when the default model is not on it.
 */
export function engineTarget(rows: ProfileRow[], port: number = DEFAULT_ENGINE_PORT): EngineTarget | undefined {
  let provider: string | undefined
  let model: string | undefined
  const providers: Record<string, unknown> = {}
  for (const row of rows) {
    if (row.id === 'agent-default-model') {
      if (typeof row.config.provider === 'string') provider = row.config.provider
      if (typeof row.config.model === 'string') model = row.config.model
    }
    if (row.id === 'llm-pi-ai') {
      const declared = row.config.providers
      if (declared !== null && typeof declared === 'object' && !Array.isArray(declared)) Object.assign(providers, declared)
    }
  }
  if (provider === undefined || model === undefined) return undefined
  const profile = providers[provider]
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) return undefined
  const { baseURL, models } = profile as { baseURL?: unknown; models?: unknown }
  if (typeof baseURL !== 'string') return undefined
  let url: URL
  try {
    url = new URL(baseURL)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!LOOPBACK.has(host)) return undefined
  const pointsAt = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
  if (pointsAt !== port) return undefined
  const entry = Array.isArray(models)
    ? (models as unknown[]).find((each) => each !== null && typeof each === 'object' && (each as { id?: unknown }).id === model)
    : undefined
  const name = (entry as { name?: unknown } | undefined)?.name
  return { provider, model, label: typeof name === 'string' && name !== '' ? name : model, host, port }
}

/**
 * What one health request found.
 *
 * `unsure` is a request that went unanswered in time: the engine may be gone,
 * or merely busy, and one such answer is not enough to say which.
 */
export type EngineHealth = 'up' | 'loading' | 'down' | 'unsure'

/**
 * Ask an engine whether it is ready.
 *
 * `GET /health`, which llama.cpp's server answers with 200 once its model is
 * loaded and 503 while it is still loading. Any other reply is a server that
 * is there but does not speak this dialect, which is still an answer; a
 * refused connection is nobody home.
 * @param target - where to ask.
 * @param timeoutMs - how long to wait for an answer.
 * @returns what was found; never rejects.
 */
export function probeEngine(
  target: Pick<EngineTarget, 'host' | 'port'>,
  timeoutMs: number = ENGINE_PROBE_TIMEOUT_MS,
): Promise<EngineHealth> {
  return new Promise((resolve) => {
    const ask = request(
      { host: target.host, port: target.port, path: '/health', method: 'GET', timeout: timeoutMs },
      (response) => {
        response.resume()
        resolve(response.statusCode === 503 ? 'loading' : 'up')
      },
    )
    ask.on('timeout', () => {
      resolve('unsure')
      ask.destroy()
    })
    ask.on('error', (error: NodeJS.ErrnoException) => {
      resolve(error.code === 'ECONNREFUSED' ? 'down' : 'unsure')
    })
    ask.end()
  })
}

/**
 * How a launcher run ended.
 *
 * A failure's `reason` is a statement that stands by itself and says who is
 * speaking — "claude-local reported: …", "claude-local exited with code 3" —
 * because it is shown as given. With `missing`, the command itself could not
 * be found or run, and the reason is a clause that completes "this app could
 * not start it: …".
 */
export type LaunchResult =
  | { ok: true }
  | { ok: false; reason: string; missing?: boolean }

/** The longest reason shown: one line of a strip has room for about this much. */
const REASON_MAX = 160

/**
 * The line of a launcher's output that best says why it failed.
 *
 * The last line marked as an error, else the last line at all — with the
 * timestamp, level and colour codes a log line opens with taken off, since
 * the reader wants the sentence, not its envelope.
 * @param output - everything the launcher printed.
 * @returns one short line, or undefined when it printed nothing usable.
 */
export function launchFailureLine(output: string): string | undefined {
  const lines = output
    // Terminal colour codes, which a launcher writing to a pipe may still emit.
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return undefined
  const chosen = [...lines].reverse().find((line) => /\b(error|fatal|failed)\b/i.test(line)) ?? lines[lines.length - 1]
  const sentence = chosen.replace(/^(\[[^\]]*\]\s*)+/, '').trim()
  if (sentence === '') return undefined
  return sentence.length <= REASON_MAX ? sentence : `${sentence.slice(0, REASON_MAX - 1)}…`
}

/** The slice of `child_process.spawn` a launcher run needs; replaceable in tests. */
export type SpawnLauncher = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; detached: true; stdio: ['ignore', number, number] },
) => {
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  unref?(): void
}

/** How much of a launcher's log is read back for the reason it failed. */
const LOG_TAIL_BYTES = 8192

/**
 * Run the launcher and wait for it to say the engine is up.
 *
 * The launcher is expected to return once the engine answers and to leave it
 * running; this waits for exactly that, for as long as it takes. There is no
 * time limit: a first start after the model files change hashes every byte of
 * them, a cold one loads tens of gigabytes, and one that has to download the
 * model is longer than any limit worth writing down. A launcher that is still
 * running is still starting.
 *
 * Three things keep the engine's life apart from this app's:
 *
 * - The launcher gets a session and process group of its own. A launcher
 *   starts the engine in its own process group and the engine stays there
 *   after the launcher has exited, so in this app's group it would be stopped
 *   by anything that signals the app's — a Ctrl-C in the terminal the app was
 *   started from, a group kill on the way out.
 * - Nothing here ever signals the launcher or its group. One interrupted
 *   halfway is how a half-started engine with no record of itself comes
 *   about, and a signal to its group reaches the engine itself.
 * - Its output goes to a file, not a pipe. A pipe closes when this app quits,
 *   and the launcher's next line of output would then end it, mid-start.
 * @param config - which command to run.
 * @param env - the environment to run it in, PATH included.
 * @param logFile - where its output goes; replaced on each run.
 * @param spawn - the process spawner.
 * @returns how the run ended; never rejects.
 */
export function runLauncher(
  config: Pick<LocalEngineConfig, 'launcher' | 'args'>,
  env: NodeJS.ProcessEnv,
  logFile: string,
  spawn: SpawnLauncher = nodeSpawn as unknown as SpawnLauncher,
): Promise<LaunchResult> {
  const name = basename(config.launcher)
  if (isServerBinary(config.launcher)) {
    return Promise.resolve({
      ok: false,
      missing: true,
      reason: `"${name}" is the server itself, not a launcher; this app starts the engine only through a launcher such as claude-local`,
    })
  }
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: LaunchResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let log: number
    try {
      mkdirSync(dirname(logFile), { recursive: true })
      log = openSync(logFile, 'w')
    } catch (error) {
      finish({ ok: false, reason: `${name} was not run: its log file could not be written (${(error as Error).message})` })
      return
    }
    let child: ReturnType<SpawnLauncher>
    try {
      child = spawn(config.launcher, config.args, { env, detached: true, stdio: ['ignore', log, log] })
    } catch (error) {
      finish({ ok: false, missing: true, reason: `"${name}" could not be run: ${(error as Error).message}` })
      return
    } finally {
      // The child holds its own copy; this one would only leak.
      closeSync(log)
    }
    // A launcher still at work must not be what keeps this app from quitting.
    child.unref?.()
    child.on('error', (error) => {
      const missing = error.code === 'ENOENT' || error.code === 'EACCES'
      finish({
        ok: false,
        missing,
        reason: missing ? `"${name}" was not found on this app's PATH` : `"${name}" could not be run: ${error.message}`,
      })
    })
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish({ ok: true })
        return
      }
      let output = ''
      try {
        // Only the tail can matter, and a launcher that logs a progress bar
        // can have written a great deal before it.
        output = readFileSync(logFile, 'utf8').slice(-LOG_TAIL_BYTES)
      } catch {
        // No log to read: the exit status is all there is to report.
      }
      const ended = signal !== null ? `was stopped by ${signal}` : `exited with code ${String(code)}`
      // Its own words when it left any, attributed to it: the reader has to
      // be able to tell what the launcher said from what this app concluded.
      const said = launchFailureLine(output)
      finish({ ok: false, reason: said === undefined ? `${name} ${ended}` : `${name} reported: ${said}` })
    })
  })
}

/** Where the engine stands, as far as this app can tell. */
export type EngineState =
  /** The default model is not on a local engine: nothing to watch. */
  | { kind: 'idle' }
  | { kind: 'up'; target: EngineTarget }
  /** On its way: this app's launcher is running (`app`), or the engine says it is loading (`engine`). */
  | { kind: 'starting'; target: EngineTarget; by: 'app' | 'engine' }
  /** Not answering. `launcher` is whether this app has a launcher it can run. */
  | { kind: 'down'; target: EngineTarget; launcher: boolean; reason?: string }
  /** The launcher ran, and the engine is still not up. */
  | { kind: 'failed'; target: EngineTarget; reason: string }

/** What the supervisor needs from the world. */
export interface EngineSupervisorDeps {
  /** The engine the default model is on right now, read fresh each time. */
  target(): EngineTarget | undefined
  probe(target: EngineTarget): Promise<EngineHealth>
  /** Run the configured launcher to completion. */
  launch(): Promise<LaunchResult>
  /** Whether `check({ startIfDown: true })` may run the launcher. */
  autoStart: boolean
  /** Called with each state that differs from the one before. */
  onState(state: EngineState): void
}

/** Watches one engine and starts it when asked to. */
export interface EngineSupervisor {
  /**
   * Look once. With `startIfDown`, a down engine is started (when auto-start
   * is on); without it, a down engine is only reported.
   */
  check(options?: { startIfDown?: boolean }): Promise<EngineState>
  /** Run the launcher now, because someone asked. */
  start(): Promise<EngineState>
  state(): EngineState
}

/** Unanswered health requests in a row before the engine counts as down. */
const MISSES_BEFORE_DOWN = 2

/**
 * Create the supervisor for the default model's engine.
 *
 * It starts the engine in two cases only: at this app's launch, and when the
 * user asks. An engine that stops while the app is running is reported and
 * left alone — someone stopped it, and an app that brought it straight back
 * would be fighting whoever did.
 * @param deps - how to find, probe and launch the engine.
 * @returns the supervisor.
 */
export function createEngineSupervisor(deps: EngineSupervisorDeps): EngineSupervisor {
  let current: EngineState = { kind: 'idle' }
  let launching: Promise<EngineState> | undefined
  let misses = 0
  let launcherMissing: string | undefined

  const set = (next: EngineState): EngineState => {
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      current = next
      deps.onState(next)
    }
    return current
  }

  const down = (target: EngineTarget): EngineState => {
    // A failure keeps its reason: the next poll finding the engine still down
    // is no news, and must not replace why with merely that.
    if (current.kind === 'failed' && current.target.port === target.port) return set({ ...current, target })
    return set(
      launcherMissing === undefined
        ? { kind: 'down', target, launcher: true }
        : { kind: 'down', target, launcher: false, reason: launcherMissing },
    )
  }

  const launchNow = (target: EngineTarget): Promise<EngineState> => {
    if (launching !== undefined) return launching
    set({ kind: 'starting', target, by: 'app' })
    launching = (async () => {
      const result = await deps.launch()
      if (!result.ok) {
        if (result.missing === true) {
          launcherMissing = result.reason
          return set({ kind: 'down', target, launcher: false, reason: result.reason })
        }
        return set({ kind: 'failed', target, reason: result.reason })
      }
      launcherMissing = undefined
      misses = 0
      const health = await deps.probe(target)
      if (health === 'up') return set({ kind: 'up', target })
      if (health === 'loading') return set({ kind: 'starting', target, by: 'engine' })
      return set({
        kind: 'failed',
        target,
        reason: `The launcher finished, but nothing answers at ${target.host}:${target.port}`,
      })
    })().finally(() => {
      launching = undefined
    })
    return launching
  }

  return {
    state: () => current,
    async check(options = {}) {
      // While the launcher runs the engine is its business, and "not up yet"
      // is not a failure — so the only thing looked for is good news. The
      // launcher goes on to warm and verify the model after the engine first
      // answers, and a launcher can hang; neither is a reason to go on saying
      // "starting" over an engine that is answering.
      if (launching !== undefined) {
        if (current.kind === 'starting') {
          const { target: awaited } = current
          if ((await deps.probe(awaited)) === 'up' && launching !== undefined) return set({ kind: 'up', target: awaited })
        }
        return current
      }
      const target = deps.target()
      if (target === undefined) {
        misses = 0
        return set({ kind: 'idle' })
      }
      const health = await deps.probe(target)
      if (launching !== undefined) return current
      if (health === 'up') {
        misses = 0
        return set({ kind: 'up', target })
      }
      if (health === 'loading') {
        misses = 0
        return set({ kind: 'starting', target, by: 'engine' })
      }
      if (health === 'unsure') {
        misses += 1
        if (misses < MISSES_BEFORE_DOWN) return current
      }
      if (options.startIfDown === true && deps.autoStart) return launchNow(target)
      return down(target)
    },
    async start() {
      const target = deps.target()
      if (target === undefined) return set({ kind: 'idle' })
      return launchNow(target)
    },
  }
}

/** What the window says about the engine, when it has something to say. */
export interface EngineNotice {
  /** `progress` while it is coming up; `problem` when it is not there. */
  tone: 'progress' | 'problem'
  /** The sentence. */
  text: string
  /** The specifics: where, and why. */
  detail: string
  /** The one thing the user can do about it from here. */
  action?: string
}

/**
 * Put a state into words.
 *
 * Each sentence names the model, because that is what the user is waiting on
 * — "the engine" is this app's word for something they chose as "Qwen 4" —
 * and says what the state means for them: whether an answer is coming.
 * @param state - where the engine stands.
 * @param launcher - the launcher's name, for the cases that have to name it.
 * @returns the notice, or undefined when there is nothing to say.
 */
export function engineNotice(state: EngineState, launcher: string = DEFAULT_ENGINE_LAUNCHER): EngineNotice | undefined {
  if (state.kind === 'idle' || state.kind === 'up') return undefined
  const { label, host, port } = state.target
  const where = `${host}:${port}`
  const name = basename(launcher)
  if (state.kind === 'starting') {
    return state.by === 'app'
      ? {
        tone: 'progress',
        text: `Starting the local model engine for ${label}…`,
        detail: `${label} can answer once it is loaded at ${where}. That takes a minute or two after a restart of the Mac, and longer the first time after the model files change.`,
      }
      : {
        tone: 'progress',
        text: `The local model engine is loading ${label}…`,
        detail: `Something is listening at ${where} and reports that the model is not ready yet.`,
      }
  }
  if (state.kind === 'failed') {
    return {
      tone: 'problem',
      text: `The local model engine did not start, so ${label} cannot answer.`,
      detail: state.reason,
      action: 'Try again',
    }
  }
  return state.launcher
    ? {
      tone: 'problem',
      text: `The local model engine is not running, so ${label} cannot answer.`,
      detail: `Nothing answers at ${where}. Messages sent now will fail with a connection error.`,
      action: 'Start engine',
    }
    : {
      tone: 'problem',
      text: `The local model engine is not running, so ${label} cannot answer.`,
      detail: `Nothing answers at ${where}, and this app could not start it: ${state.reason ?? `"${name}" is unavailable`}.`,
      action: 'Try again',
    }
}

/**
 * Decides whether a notice is showing, given that the user may have closed it.
 *
 * Closing a notice hides that problem, not the next one: once the engine has
 * been up, or has started coming up, a new failure is news again.
 * @returns the gate.
 */
export function createNoticeGate(): {
  /** The notice to show for a state, or undefined when it is hidden or there is none. */
  show(state: EngineState, launcher?: string): EngineNotice | undefined
  /** The user closed what is showing. */
  dismiss(): void
} {
  let dismissed = false
  let last: EngineState['kind'] = 'idle'
  return {
    show(state, launcher) {
      if (state.kind === 'idle' || state.kind === 'up' || state.kind === 'starting') dismissed = false
      last = state.kind
      const notice = engineNotice(state, launcher)
      return dismissed ? undefined : notice
    },
    dismiss() {
      if (last === 'down' || last === 'failed') dismissed = true
    },
  }
}
