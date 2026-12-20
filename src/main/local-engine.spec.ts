import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configRows } from './harness-profile'
import { load } from 'js-yaml'
import {
  createEngineSupervisor,
  createNoticeGate,
  DEFAULT_ENGINE_PORT,
  engineNotice,
  engineTarget,
  isServerBinary,
  launchFailureLine,
  localEngineConfig,
  probeEngine,
  runLauncher,
  type EngineHealth,
  type EngineState,
  type EngineTarget,
  type LaunchResult,
  type SpawnLauncher,
} from './local-engine'

/** A profile patch as the harness writes it, parsed the way the app reads it. */
function rows(yaml: string) {
  return configRows(load(yaml))
}

/** The profile this feature was built for: Qwen 4 on the claude-local engine. */
const QWEN4 = `
- id: ui-settings-general
  name: "@deepseek-ai/dsh-client-ui-settings-general"
  config:
    welcomeNoticeVersion: 2026-08-13.1
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      claude-local:
        displayName: Claude-Local
        apiKeyEnv: OLLAMA_API_KEY
        api: anthropic-messages
        baseURL: http://127.0.0.1:8080
        models:
          - id: qwen4-35b-a3b
            name: Qwen 4 35B
            contextWindow: 262144
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: claude-local
    model: qwen4-35b-a3b
`

const TARGET: EngineTarget = { provider: 'claude-local', model: 'qwen4-35b-a3b', label: 'Qwen 4 35B', host: '127.0.0.1', port: 8080 }

/** One provider and a default model on it, with the given endpoint. */
function profile(baseURL: string, extra = ''): string {
  return `
- id: llm-pi-ai
  config:
    providers:
      local:
        api: openai-completions
        baseURL: ${baseURL}
        models:
          - id: some-model
${extra}
- id: agent-default-model
  config:
    provider: local
    model: some-model
`
}

describe('engineTarget', () => {
  it('finds the engine the default model answers from, and what the harness calls that model', () => {
    expect(engineTarget(rows(QWEN4))).toEqual(TARGET)
  })

  it.each([
    ['http://localhost:8080', 'localhost'],
    ['http://[::1]:8080/v1', '::1'],
    ['http://127.0.0.1:8080/v1', '127.0.0.1'],
  ])('counts %s as this machine', (baseURL, host) => {
    expect(engineTarget(rows(profile(baseURL)))).toMatchObject({ host, port: 8080 })
  })

  // reason: the app starts and reports on one engine. A provider anywhere
  // else is not its to start, and saying "the local engine is down" about a
  // hosted model would be wrong in a way that sends people looking.
  it.each([
    ['a hosted provider', 'https://api.example.com/v1'],
    ['another machine on the network', 'http://192.168.1.20:8080'],
    ['a different local server, such as Ollama', 'http://127.0.0.1:11434/v1'],
    ['a local server on the default web port', 'http://127.0.0.1'],
    ['something that is not a web address', 'unix:///tmp/engine.sock'],
    ['text that is not an address at all', 'not a url'],
  ])('is nothing to watch when the default model is on %s', (_case, baseURL) => {
    expect(engineTarget(rows(profile(JSON.stringify(baseURL))))).toBeUndefined()
  })

  it('follows a configured port instead of the default one', () => {
    const elsewhere = rows(profile('http://127.0.0.1:9090'))
    expect(engineTarget(elsewhere)).toBeUndefined()
    expect(engineTarget(elsewhere, 9090)).toMatchObject({ host: '127.0.0.1', port: 9090 })
  })

  it('names the model by its id when the profile gives it no display name', () => {
    expect(engineTarget(rows(profile('http://127.0.0.1:8080')))?.label).toBe('some-model')
  })

  it('takes the last default-model row, as the harness does when it applies them in order', () => {
    const later = `${QWEN4}
- id: agent-default-model
  config:
    provider: deepseek
    model: deepseek-v4
`
    expect(engineTarget(rows(later))).toBeUndefined()
  })

  it('reads providers declared across more than one row', () => {
    const split = `
- id: llm-pi-ai
  config:
    providers:
      hosted:
        baseURL: https://api.example.com
- id: llm-pi-ai
  config:
    providers:
      local:
        baseURL: http://127.0.0.1:8080
        models:
          - id: m
            name: Local M
- id: agent-default-model
  config:
    provider: local
    model: m
`
    expect(engineTarget(rows(split))).toMatchObject({ provider: 'local', label: 'Local M' })
  })

  it.each([
    ['no default model at all', '- id: llm-pi-ai\n  config:\n    providers:\n      local:\n        baseURL: http://127.0.0.1:8080\n'],
    ['a default model on a provider the profile does not describe', '- id: agent-default-model\n  config:\n    provider: gone\n    model: m\n'],
    ['a provider with no endpoint of its own', '- id: llm-pi-ai\n  config:\n    providers:\n      local:\n        api: x\n- id: agent-default-model\n  config:\n    provider: local\n    model: m\n'],
    ['a providers section that is not a map', '- id: llm-pi-ai\n  config:\n    providers: none\n- id: agent-default-model\n  config:\n    provider: local\n    model: m\n'],
    ['an empty profile', '[]\n'],
  ])('is nothing to watch for %s', (_case, yaml) => {
    expect(engineTarget(rows(yaml))).toBeUndefined()
  })
})

describe('probeEngine', () => {
  const servers: Server[] = []
  /** A server on a port of its own that answers every request with one status. */
  async function answering(status: number): Promise<{ host: string; port: number }> {
    const server = createServer((_request, response) => {
      response.statusCode = status
      response.end('{}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { host: '127.0.0.1', port: (server.address() as AddressInfo).port }
  }
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
  })

  it('reports an engine that answers 200 as up', async () => {
    expect(await probeEngine(await answering(200))).toBe('up')
  })

  // llama.cpp's server binds its port first and loads the model after; a
  // message sent in between fails, so "listening" is not yet "ready".
  it('reports an engine that answers 503 as still loading', async () => {
    expect(await probeEngine(await answering(503))).toBe('loading')
  })

  it('reports a server with no health route as up: it is there, and what it serves is not this app’s to judge', async () => {
    expect(await probeEngine(await answering(404))).toBe('up')
  })

  it('reports a port nobody listens on as down', async () => {
    const { port } = await answering(200)
    await new Promise((resolve) => servers.splice(0)[0].close(resolve))
    expect(await probeEngine({ host: '127.0.0.1', port })).toBe('down')
  })

  // reason: an engine busy with a long request can be slow to answer, and
  // calling that "down" would put a false alarm on screen mid-answer.
  it('reports a connection that is accepted but never answered as unsure, not down', async () => {
    const silent = createTcpServer(() => {})
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    try {
      expect(await probeEngine({ host: '127.0.0.1', port: (silent.address() as AddressInfo).port }, 150)).toBe('unsure')
    } finally {
      silent.close()
    }
  })
})

describe('launchFailureLine', () => {
  it('picks the line that says what went wrong, without its timestamp and level', () => {
    const output = [
      '[2026-12-19T12:36:07+0100] [INFO] preflight: checking host...',
      '[2026-12-19T12:36:07+0100] [ERROR] memory budget exceeded: need ~66 GB, 40 GB free',
      '[2026-12-19T12:36:07+0100] [INFO] exiting',
    ].join('\n')
    expect(launchFailureLine(output)).toBe('memory budget exceeded: need ~66 GB, 40 GB free')
  })

  it('falls back to the last line when none is marked as an error', () => {
    expect(launchFailureLine('checking\nport 8080 is held by another process\n')).toBe('port 8080 is held by another process')
  })

  it('reads past terminal colour codes', () => {
    expect(launchFailureLine('\u001b[31m[ERROR] model file missing\u001b[0m\n')).toBe('model file missing')
  })

  it('cuts a very long line to what one strip can show', () => {
    const line = launchFailureLine(`error: ${'x'.repeat(400)}`)
    expect(line?.length).toBe(160)
    expect(line?.endsWith('…')).toBe(true)
  })

  it('has nothing to offer for a launcher that printed nothing', () => {
    expect(launchFailureLine('\n  \n')).toBeUndefined()
  })
})

/** A stand-in process: emits what the test tells it to, and records being let go of or signalled. */
function fakeChild() {
  return Object.assign(new EventEmitter(), { unref: vi.fn(), kill: vi.fn() })
}

/** A log file of the test's own. */
function logFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'dsh-engine-log-')), 'runtime', 'engine-launcher.log')
}

describe('runLauncher', () => {
  const CONFIG = { launcher: 'claude-local', args: ['models'] }

  it('runs the configured launcher with its arguments and the given environment', async () => {
    const child = fakeChild()
    const spawn = vi.fn(() => child)
    const run = runLauncher(CONFIG, { PATH: '/home/me/.local/bin:/usr/bin' }, logFile(), spawn as unknown as SpawnLauncher)
    child.emit('close', 0, null)
    expect(await run).toEqual({ ok: true })
    expect(spawn).toHaveBeenCalledWith('claude-local', ['models'], expect.objectContaining({ env: { PATH: '/home/me/.local/bin:/usr/bin' } }))
  })

  // reason: a launcher starts the engine in its own process group, and the
  // engine stays there after the launcher exits. In this app's group it would
  // be stopped by whatever signals the app's — so the launcher gets its own.
  it('gives the launcher a process group of its own, and lets go of it', async () => {
    const child = fakeChild()
    const spawn = vi.fn(() => child)
    const run = runLauncher(CONFIG, {}, logFile(), spawn as unknown as SpawnLauncher)
    child.emit('close', 0, null)
    await run
    expect((spawn.mock.calls[0] as unknown as [string, string[], { detached: boolean }])[2].detached).toBe(true)
    expect(child.unref).toHaveBeenCalledTimes(1)
  })

  // reason: a pipe closes when this app quits, and the launcher's next line
  // of output would then end it mid-start. A file is there either way.
  it('sends the launcher’s output to a log file, not to a pipe held by this app', async () => {
    const child = fakeChild()
    const file = logFile()
    const spawn = vi.fn((_command: string, _args: readonly string[], options: { stdio: [string, number, number] }) => {
      expect(options.stdio[0]).toBe('ignore')
      expect(typeof options.stdio[1]).toBe('number')
      expect(options.stdio[2]).toBe(options.stdio[1])
      writeSync(options.stdio[1], '[12:00] [INFO] preflight\n')
      return child
    })
    const run = runLauncher(CONFIG, {}, file, spawn as unknown as SpawnLauncher)
    child.emit('close', 0, null)
    await run
    expect(readFileSync(file, 'utf8')).toBe('[12:00] [INFO] preflight\n')
  })

  it('reports why a launcher that exited with an error did so, in the launcher’s own words', async () => {
    const child = fakeChild()
    const spawn = (_command: string, _args: readonly string[], options: { stdio: [string, number, number] }) => {
      writeSync(options.stdio[1], '[12:00] [INFO] preflight\n[12:00] [ERROR] model hash mismatch for qwen4-35b-a3b\n')
      return child
    }
    const run = runLauncher(CONFIG, {}, logFile(), spawn as unknown as SpawnLauncher)
    child.emit('close', 40, null)
    expect(await run).toEqual({ ok: false, reason: 'claude-local reported: model hash mismatch for qwen4-35b-a3b' })
  })

  it('says how a silent launcher ended', async () => {
    const child = fakeChild()
    const run = runLauncher(CONFIG, {}, logFile(), (() => child) as unknown as SpawnLauncher)
    child.emit('close', 3, null)
    expect(await run).toEqual({ ok: false, reason: 'claude-local exited with code 3' })
  })

  it('does not carry one run’s log into the next', async () => {
    const file = logFile()
    const failing = fakeChild()
    const first = runLauncher(CONFIG, {}, file, ((_c: string, _a: readonly string[], options: { stdio: [string, number, number] }) => {
      writeSync(options.stdio[1], '[ERROR] first failure\n')
      return failing
    }) as unknown as SpawnLauncher)
    failing.emit('close', 1, null)
    await first
    const silent = fakeChild()
    const second = runLauncher(CONFIG, {}, file, (() => silent) as unknown as SpawnLauncher)
    silent.emit('close', 20, null)
    expect(await second).toEqual({ ok: false, reason: 'claude-local exited with code 20' })
  })

  // reason: "not installed" and "ran and failed" need different words on
  // screen — one is fixed in a terminal, the other by reading the reason.
  it('marks a launcher that is not on the PATH as missing, not as failed', async () => {
    const child = fakeChild()
    const run = runLauncher(CONFIG, {}, logFile(), (() => child) as unknown as SpawnLauncher)
    child.emit('error', Object.assign(new Error('spawn claude-local ENOENT'), { code: 'ENOENT' }))
    expect(await run).toEqual({ ok: false, missing: true, reason: '"claude-local" was not found on this app\'s PATH' })
  })

  // The rule this feature is built on: the engine is started through its
  // launcher, never as a server binary. Nothing is run at all.
  it.each(['llama-server', '/opt/homebrew/bin/llama-server'])('refuses to run %s, without spawning anything', async (launcher) => {
    const spawn = vi.fn() as unknown as SpawnLauncher
    const result = await runLauncher({ launcher, args: ['-m', 'model.gguf'] }, {}, logFile(), spawn)
    expect(result).toMatchObject({ ok: false, missing: true })
    expect((result as { reason: string }).reason).toContain('not a launcher')
    expect(spawn).not.toHaveBeenCalled()
  })

  // reason: a first start hashes the model, a cold one loads tens of
  // gigabytes, and one that downloads it takes longer than any limit. And a
  // launcher interrupted halfway — or signalled at all, since the engine
  // shares its process group — is how a broken engine comes about.
  it('waits for as long as the launcher takes, and never signals it', async () => {
    const child = fakeChild()
    const run = runLauncher(CONFIG, {}, logFile(), (() => child) as unknown as SpawnLauncher)
    const stillWaiting = await Promise.race([run.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 150))])
    expect(stillWaiting).toBe(true)
    child.emit('close', 0, null)
    expect(await run).toEqual({ ok: true })
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('says so when it cannot keep the launcher’s log, instead of running it blind', async () => {
    const spawn = vi.fn() as unknown as SpawnLauncher
    const result = await runLauncher(CONFIG, {}, '/dev/null/not-a-directory/engine-launcher.log', spawn)
    expect(result).toMatchObject({ ok: false })
    expect((result as { reason: string }).reason).toContain('claude-local was not run: its log file could not be written')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('runs a real command to completion, and reads a real failure back from its log', async () => {
    expect(await runLauncher({ launcher: process.execPath, args: ['-e', 'process.exit(0)'] }, process.env, logFile())).toEqual({ ok: true })
    expect(
      await runLauncher({ launcher: process.execPath, args: ['-e', 'console.error("[t] [ERROR] no weights"); process.exit(2)'] }, process.env, logFile()),
    ).toEqual({ ok: false, reason: 'node reported: no weights' })
  })

  it('really does start the command in a process group apart from this one', async () => {
    const file = logFile()
    // The child reports its own pid and process group, as the system sees them.
    const script = 'process.stdout.write(require("node:child_process").execFileSync("ps", ["-o", "pid=,pgid=", "-p", String(process.pid)]).toString())'
    expect(await runLauncher({ launcher: process.execPath, args: ['-e', script] }, process.env, file)).toEqual({ ok: true })
    const [pid, group] = readFileSync(file, 'utf8').trim().split(/\s+/).map(Number)
    const own = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)]).toString().trim())
    expect(group).toBe(pid)
    expect(group).not.toBe(own)
  })

  it('finds out for itself that a command does not exist', async () => {
    const result = await runLauncher({ launcher: 'dsh-desktop-no-such-launcher', args: [] }, { PATH: '/usr/bin:/bin' }, logFile())
    expect(result).toMatchObject({ ok: false, missing: true })
  })
})

/**
 * A supervisor over a scripted engine.
 * @param script - what the engine answers, what the launcher does, and whether auto-start is on.
 * @returns the supervisor and what it was seen to do.
 */
function supervised(script: {
  target?: () => EngineTarget | undefined
  health: EngineHealth[]
  launch?: () => Promise<LaunchResult>
  autoStart?: boolean
}) {
  const states: EngineState[] = []
  const health = [...script.health]
  const launch = vi.fn(script.launch ?? (async (): Promise<LaunchResult> => ({ ok: true })))
  const probe = vi.fn(async (): Promise<EngineHealth> => health.shift() ?? 'down')
  const supervisor = createEngineSupervisor({
    target: script.target ?? (() => TARGET),
    probe,
    launch,
    autoStart: script.autoStart ?? true,
    onState: (state) => states.push(state),
  })
  return { supervisor, states, launch, probe }
}

describe('the engine supervisor, at launch', () => {
  it('starts an engine that is down, and reports it up once the launcher has brought it up', async () => {
    const { supervisor, states, launch } = supervised({ health: ['down', 'up'] })
    expect(await supervisor.check({ startIfDown: true })).toEqual({ kind: 'up', target: TARGET })
    expect(launch).toHaveBeenCalledTimes(1)
    expect(states.map((state) => state.kind)).toEqual(['starting', 'up'])
    expect(states[0]).toEqual({ kind: 'starting', target: TARGET, by: 'app' })
  })

  it('leaves an engine that is already up alone', async () => {
    const { supervisor, launch } = supervised({ health: ['up'] })
    expect(await supervisor.check({ startIfDown: true })).toEqual({ kind: 'up', target: TARGET })
    expect(launch).not.toHaveBeenCalled()
  })

  // Someone else is already starting it; a second launcher would only race the first.
  it('waits for an engine that is already loading instead of launching a second time', async () => {
    const { supervisor, launch } = supervised({ health: ['loading'] })
    expect(await supervisor.check({ startIfDown: true })).toEqual({ kind: 'starting', target: TARGET, by: 'engine' })
    expect(launch).not.toHaveBeenCalled()
  })

  it('runs nothing and asks nothing when the default model is not on a local engine', async () => {
    const { supervisor, launch, probe, states } = supervised({ target: () => undefined, health: ['down'] })
    expect(await supervisor.check({ startIfDown: true })).toEqual({ kind: 'idle' })
    expect(launch).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(states).toEqual([])
  })

  it('only reports a down engine when auto-start is switched off', async () => {
    const { supervisor, launch } = supervised({ health: ['down'], autoStart: false })
    expect(await supervisor.check({ startIfDown: true })).toEqual({ kind: 'down', target: TARGET, launcher: true })
    expect(launch).not.toHaveBeenCalled()
  })

  it('says why when the launcher fails', async () => {
    const { supervisor } = supervised({
      health: ['down'],
      launch: async () => ({ ok: false, reason: 'memory budget exceeded' }),
    })
    expect(await supervisor.check({ startIfDown: true })).toEqual({ kind: 'failed', target: TARGET, reason: 'memory budget exceeded' })
  })

  it('reports an engine it has no launcher for as down, with what was missing', async () => {
    const missing = '"claude-local" was not found on this app\'s PATH'
    const { supervisor } = supervised({
      health: ['down'],
      launch: async () => ({ ok: false, missing: true, reason: missing }),
    })
    expect(await supervisor.check({ startIfDown: true })).toEqual({ kind: 'down', target: TARGET, launcher: false, reason: missing })
  })

  it('does not take the launcher’s word for it: an engine that still does not answer has failed to start', async () => {
    const { supervisor } = supervised({ health: ['down', 'down'] })
    expect(await supervisor.check({ startIfDown: true })).toEqual({
      kind: 'failed',
      target: TARGET,
      reason: 'The launcher finished, but nothing answers at 127.0.0.1:8080',
    })
  })
})

describe('the engine supervisor, while the app runs', () => {
  // reason: an engine that stops mid-session was stopped by someone. An app
  // that brought it straight back would be fighting whoever did.
  it('reports an engine that stops, and does not start it again by itself', async () => {
    const { supervisor, launch, states } = supervised({ health: ['up', 'down', 'down'] })
    await supervisor.check({ startIfDown: true })
    expect(await supervisor.check()).toEqual({ kind: 'down', target: TARGET, launcher: true })
    await supervisor.check()
    expect(launch).not.toHaveBeenCalled()
    expect(states.map((state) => state.kind)).toEqual(['up', 'down'])
  })

  it('starts it when the user asks', async () => {
    const { supervisor, launch } = supervised({ health: ['up', 'down', 'up'] })
    await supervisor.check({ startIfDown: true })
    await supervisor.check()
    expect(await supervisor.start()).toEqual({ kind: 'up', target: TARGET })
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it('notices an engine that someone else brought back', async () => {
    const { supervisor, states } = supervised({ health: ['down', 'up'], autoStart: false })
    await supervisor.check()
    await supervisor.check()
    expect(states.map((state) => state.kind)).toEqual(['down', 'up'])
  })

  it('needs two unanswered checks in a row before calling a slow engine down', async () => {
    const { supervisor, states } = supervised({ health: ['up', 'unsure', 'up', 'unsure', 'unsure'] })
    await supervisor.check()
    expect((await supervisor.check()).kind).toBe('up')
    await supervisor.check()
    expect((await supervisor.check()).kind).toBe('up')
    expect((await supervisor.check()).kind).toBe('down')
    expect(states.map((state) => state.kind)).toEqual(['up', 'down'])
  })

  it('runs one launcher at a time, however many times it is asked', async () => {
    let finish: (result: LaunchResult) => void = () => {}
    const { supervisor, launch } = supervised({
      health: ['down', 'down', 'up'],
      launch: () => new Promise((resolve) => (finish = resolve)),
    })
    const first = supervisor.check({ startIfDown: true })
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1))
    const second = supervisor.start()
    // A check made while the launcher runs finds the engine not up yet, and
    // that is not a failure: it is still starting.
    expect(await supervisor.check()).toEqual({ kind: 'starting', target: TARGET, by: 'app' })
    finish({ ok: true })
    expect(await first).toEqual({ kind: 'up', target: TARGET })
    expect(await second).toEqual({ kind: 'up', target: TARGET })
    expect(launch).toHaveBeenCalledTimes(1)
  })

  // The launcher goes on to warm and verify the model after the engine first
  // answers, and a launcher can hang. Neither is a reason to keep saying
  // "starting" over an engine that is answering.
  it('reports an engine that answers while the launcher is still at work as up', async () => {
    let finish: (result: LaunchResult) => void = () => {}
    const { supervisor, launch, states } = supervised({
      health: ['down', 'up', 'up'],
      launch: () => new Promise((resolve) => (finish = resolve)),
    })
    const launched = supervisor.check({ startIfDown: true })
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1))
    expect(await supervisor.check()).toEqual({ kind: 'up', target: TARGET })
    finish({ ok: true })
    expect(await launched).toEqual({ kind: 'up', target: TARGET })
    expect(states.map((state) => state.kind)).toEqual(['starting', 'up'])
  })

  // reason: there is no time limit on a start. A launcher that is still
  // running is still starting, and saying "failed" over one that is hashing
  // or downloading the model would invite a second start on top of it.
  it('goes on saying starting for as long as the launcher runs', async () => {
    const { supervisor, launch, states } = supervised({ health: ['down'], launch: () => new Promise(() => {}) })
    void supervisor.check({ startIfDown: true })
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1))
    for (let look = 0; look < 5; look += 1) {
      expect(await supervisor.check()).toEqual({ kind: 'starting', target: TARGET, by: 'app' })
    }
    void supervisor.start()
    expect(launch).toHaveBeenCalledTimes(1)
    expect(states.map((state) => state.kind)).toEqual(['starting'])
  })

  it('keeps the reason for a failed start while the engine stays down', async () => {
    const { supervisor, states } = supervised({
      health: ['down', 'down', 'down'],
      launch: async () => ({ ok: false, reason: 'port 8080 is held by another process' }),
    })
    await supervisor.check({ startIfDown: true })
    await supervisor.check()
    expect(await supervisor.check()).toMatchObject({ kind: 'failed', reason: 'port 8080 is held by another process' })
    expect(states).toHaveLength(2)
  })

  it('stops watching when the default model moves off the local engine, and starts again when it moves back', async () => {
    let on = true
    const { supervisor, states } = supervised({ target: () => (on ? TARGET : undefined), health: ['up', 'up'] })
    await supervisor.check()
    on = false
    expect(await supervisor.check()).toEqual({ kind: 'idle' })
    on = true
    expect((await supervisor.check()).kind).toBe('up')
    expect(states.map((state) => state.kind)).toEqual(['up', 'idle', 'up'])
  })

  it('tries the launcher again when asked, after it was missing', async () => {
    let installed = false
    const { supervisor } = supervised({
      health: ['down', 'up'],
      launch: async () => (installed ? { ok: true } : { ok: false, missing: true, reason: 'not found' }),
    })
    expect((await supervisor.check({ startIfDown: true })).kind).toBe('down')
    installed = true
    expect(await supervisor.start()).toEqual({ kind: 'up', target: TARGET })
  })
})

describe('engineNotice', () => {
  it.each([{ kind: 'idle' as const }, { kind: 'up' as const, target: TARGET }])('says nothing when there is nothing to say ($kind)', (state) => {
    expect(engineNotice(state)).toBeUndefined()
  })

  it('says the engine is being started, for which model, and that it can take a while', () => {
    const notice = engineNotice({ kind: 'starting', target: TARGET, by: 'app' })
    expect(notice).toMatchObject({ tone: 'progress', text: 'Starting the local model engine for Qwen 4 35B…' })
    expect(notice?.detail).toContain('127.0.0.1:8080')
    expect(notice?.detail).toContain('longer the first time after the model files change')
    expect(notice?.action).toBeUndefined()
  })

  it('says the engine is loading when it is something else that started it', () => {
    expect(engineNotice({ kind: 'starting', target: TARGET, by: 'engine' })).toMatchObject({
      tone: 'progress',
      text: 'The local model engine is loading Qwen 4 35B…',
    })
  })

  // What this replaces is the harness's bare "connection error": the notice
  // has to say what is not running, what that means, and what to do.
  it('says a down engine is not running, what that costs, and offers to start it', () => {
    expect(engineNotice({ kind: 'down', target: TARGET, launcher: true })).toEqual({
      tone: 'problem',
      text: 'The local model engine is not running, so Qwen 4 35B cannot answer.',
      detail: 'Nothing answers at 127.0.0.1:8080. Messages sent now will fail with a connection error.',
      action: 'Start engine',
    })
  })

  it('says why it could not start the engine itself when it has no launcher', () => {
    const notice = engineNotice({ kind: 'down', target: TARGET, launcher: false, reason: '"claude-local" was not found on this app\'s PATH' })
    expect(notice?.detail).toBe('Nothing answers at 127.0.0.1:8080, and this app could not start it: "claude-local" was not found on this app\'s PATH.')
    expect(notice?.action).toBe('Try again')
  })

  // The reason is shown as given: it already says who is speaking, and a
  // prefix here would put the launcher's name in front of the app's own
  // conclusions too.
  it('gives the reason for a failed start exactly as it was reported', () => {
    expect(engineNotice({ kind: 'failed', target: TARGET, reason: 'claude-local reported: memory budget exceeded' })).toEqual({
      tone: 'problem',
      text: 'The local model engine did not start, so Qwen 4 35B cannot answer.',
      detail: 'claude-local reported: memory budget exceeded',
      action: 'Try again',
    })
    expect(engineNotice({ kind: 'failed', target: TARGET, reason: 'The launcher finished, but nothing answers at 127.0.0.1:8080' })?.detail)
      .toBe('The launcher finished, but nothing answers at 127.0.0.1:8080')
  })
})

describe('the notice gate', () => {
  const DOWN: EngineState = { kind: 'down', target: TARGET, launcher: true }

  it('shows what there is to show', () => {
    expect(createNoticeGate().show(DOWN)?.action).toBe('Start engine')
  })

  it('hides a problem the user closed, for as long as it is the same problem', () => {
    const gate = createNoticeGate()
    gate.show(DOWN)
    gate.dismiss()
    expect(gate.show(DOWN)).toBeUndefined()
    expect(gate.show({ kind: 'failed', target: TARGET, reason: 'x' })).toBeUndefined()
  })

  it('shows the next problem after the engine has been up in between', () => {
    const gate = createNoticeGate()
    gate.show(DOWN)
    gate.dismiss()
    gate.show({ kind: 'up', target: TARGET })
    expect(gate.show(DOWN)).toBeDefined()
  })

  it('shows progress again when a start is asked for after closing', () => {
    const gate = createNoticeGate()
    gate.show(DOWN)
    gate.dismiss()
    expect(gate.show({ kind: 'starting', target: TARGET, by: 'app' })?.tone).toBe('progress')
  })

  it('does not let progress be closed: it goes away by itself', () => {
    const gate = createNoticeGate()
    const starting: EngineState = { kind: 'starting', target: TARGET, by: 'app' }
    gate.show(starting)
    gate.dismiss()
    expect(gate.show(starting)).toBeDefined()
  })
})

describe('the launcher configuration', () => {
  it('defaults to claude-local models on port 8080, started at launch', () => {
    expect(localEngineConfig(undefined)).toEqual({ launcher: 'claude-local', args: ['models'], port: DEFAULT_ENGINE_PORT, autoStart: true })
    expect(DEFAULT_ENGINE_PORT).toBe(8080)
  })

  it('keeps what a stored section sets, and defaults the rest', () => {
    expect(localEngineConfig({ launcher: '/opt/bin/start-engine', port: 9090 })).toEqual({
      launcher: '/opt/bin/start-engine',
      args: ['models'],
      port: 9090,
      autoStart: true,
    })
  })

  it.each(['llama-server', '/opt/homebrew/bin/llama-server', 'LLAMA-SERVER.EXE'])('knows %s is the server, not a launcher', (command) => {
    expect(isServerBinary(command)).toBe(true)
  })

  it.each(['claude-local', '/Users/me/.local/bin/claude-local', 'start-llama-server.sh'])('accepts %s as a launcher', (command) => {
    expect(isServerBinary(command)).toBe(false)
  })
})
