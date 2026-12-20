import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { expect, test, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const APP_DIR = join(__dirname, '..', 'release', 'mac-arm64', 'DeepSeek Harness.app')

/**
 * The pty helper inside the packaged app.
 *
 * node-pty spawns this binary for every terminal, and its published tarball
 * ships it without the executable bit. electron-builder copies the mode it
 * finds and a signed bundle cannot be repaired afterwards, so the packaged
 * artifact is the only place worth asserting it.
 */
const SPAWN_HELPER = join(
  APP_DIR,
  'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty',
  'prebuilds', 'darwin-arm64', 'spawn-helper',
)
const APP = join(APP_DIR, 'Contents', 'MacOS', 'DeepSeek Harness')

/**
 * The harness checkout this test points the packaged app at.
 *
 * `dsh-desktop` and `deepseek-harness` are sibling checkouts under the same
 * parent directory (see `docs/superpowers/plans/2026-08-21-dsh-desktop.md`),
 * so the path is derived from this test file's own location rather than
 * hardcoded, keeping it portable across machines that follow that layout.
 */
const HARNESS_REPO = join(__dirname, '..', '..', 'deepseek-harness')

/**
 * Wait for one of the app's windows to be showing a matching URL.
 *
 * The app has two windows with different lifetimes — a splash that is
 * destroyed and a main window that outlives it — so a window is found by what
 * it is showing rather than by `firstWindow()`, which resolves to whichever
 * one Electron happened to create first.
 * @param app - the launched Electron application.
 * @param pattern - the URL to wait for.
 * @returns the matching page.
 */
async function waitForWindowUrl(app: ElectronApplication, pattern: RegExp): Promise<Page> {
  const deadline = Date.now() + 90_000
  for (;;) {
    const match = app.windows().find((page) => pattern.test(page.url()))
    if (match !== undefined) return match
    if (Date.now() > deadline) {
      throw new Error(`no window matched ${pattern}; open windows: ${app.windows().map((page) => page.url()).join(', ') || '(none)'}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/**
 * Build a `desktop.json` pointing at a local harness checkout, in a fresh
 * `$DSH_HOME` this test owns.
 *
 * Without this, the app falls back to the developer's real `~/.dsh`: on a
 * machine where that directory has been cleared for a first-run test, the
 * app correctly opens Settings instead of booting a harness, and the test
 * times out waiting for a `127.0.0.1` URL. Provisioning `$DSH_HOME` here
 * makes the test depend on nothing about the machine's real state, so it
 * passes whether or not `~/.dsh` exists.
 * @returns the `$DSH_HOME` directory this run should use.
 */
function provisionDshHome(): string {
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-desktop-smoke-home-'))
  const config = {
    harness: { kind: 'local', repo: HARNESS_REPO },
    pnpmPath: execFileSync('which', ['pnpm']).toString().trim(),
  }
  writeFileSync(join(dshHome, 'desktop.json'), `${JSON.stringify(config, undefined, 2)}\n`)
  // A harness on a home with no workspace makes one for its first session,
  // under the account's Documents folder — the real one, whatever `$DSH_HOME`
  // says. Pointed here instead, so a test run leaves nothing in it.
  const documents = join(dshHome, 'documents')
  mkdirSync(documents)
  mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
  writeFileSync(
    join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
    `- id: workspace-controller\n  config:\n    documentsDirectory: ${JSON.stringify(documents)}\n`,
  )
  return dshHome
}

/**
 * Processes still carrying this app's `--patch` marker on their command line.
 *
 * The marker is the generated overlay's path, which every harness child this
 * app spawns receives as `--patch <path>` (see `spawnFor` in
 * `src/main/harness-source.ts`) in both local and managed source modes. It is
 * unique to this app's own `userData` directory, so a `pgrep -f` match on it
 * cannot pick up a harness session the user launched separately. It is read
 * from the running app rather than reconstructed here, so the check cannot
 * quietly go vacuous if the generated location moves.
 * @param marker - the `--patch` path the app passes its children.
 * @returns `pgrep -fl` output for the marker, trimmed to '' when nothing matches.
 */
function findLeakedChildren(marker: string): string {
  try {
    return execFileSync('pgrep', ['-fl', marker]).toString().trim()
  } catch (error) {
    // pgrep exits 1 when nothing matches, which is the passing case; any
    // other exit code is a real failure (e.g. bad pattern) and must surface.
    if ((error as { status?: number }).status === 1) return ''
    throw error
  }
}

// Playwright's 30s default covers none of this: a cold launch builds the
// harness overlay, boots a child, and may install a missing plugin first.
test.setTimeout(180_000)

test('launches, renders the harness UI, and leaves no orphans', async () => {
  // Its own user-data directory, for two reasons: Electron's single-instance
  // lock is keyed on that path, so without this the test fails outright
  // whenever the developer has the app open; and the runtime files the app
  // generates land there, keeping the real installation untouched.
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-smoke-'))
  const dshHome = provisionDshHome()
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })
  let marker: string
  try {
    const userData: string = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    marker = join(userData, 'runtime', 'desktop.patch.yml')
    // The splash is what appears first: it checks the install and repairs what
    // is missing before the harness boots, so the harness window arrives
    // afterwards rather than immediately. All three halves are pinned — that
    // the splash appears, that the harness window follows, and that the splash
    // then goes away rather than being left behind as a frameless window with
    // no close button.
    const splash = await waitForWindowUrl(app, /startup\.html$/)
    const window = await waitForWindowUrl(app, /^http:\/\/127\.0\.0\.1:\d+/)
    await window.waitForLoadState('domcontentloaded', { timeout: 90_000 })
    // Asked of the main process rather than of Playwright's page handle: the
    // splash is destroyed, and what matters is that no window is left holding
    // it, not how the driver reports that page.
    // reason: the window is created hidden and no longer shows itself on
    // `ready-to-show` — that event belongs to the divider page, which loads
    // immediately. Only the harness view finishing a load may reveal it.
    await expect
      .poll(
        async () =>
          await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().some((each) => each.getContentSize()[0] > 800 && each.isVisible()),
          ),
        { timeout: 30_000 },
      )
      .toBe(true)

    // The pane starts closed, so the harness view has the whole window: its
    // width is the window's own, not a fraction of it.
    // Harness, editor, files, terminal, web. With every column closed the
    // harness has everything except the rail at the edge, and nothing else
    // has width.
    const closed = await app.evaluate(({ BrowserWindow }) => {
      const [main] = BrowserWindow.getAllWindows().filter((each) => each.getContentSize()[0] > 800)
      const [width] = main.getContentSize()
      const widths = main.contentView.children.map((child) => child.getBounds().width)
      return { widths, width }
    })
    expect(closed.widths[0]).toBeGreaterThan(closed.width - 60)
    expect(closed.widths[0]).toBeLessThan(closed.width)
    expect(closed.widths.slice(1)).toEqual([0, 0, 0, 0])

    await expect
      .poll(
        async () =>
          await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().map((each) => each.webContents.getURL()),
          ),
        { timeout: 30_000 },
      )
      .not.toContain(splash.url())

    // Asked of the Electron main process, whose fs understands app.asar.
    // getAppPath() already resolves to the app.asar path on this build (verified
    // by printing it during development), so it is used directly rather than
    // the dirname(...)/app.asar wrapping the brief describes as a fallback.
    const appPath: string = await app.evaluate(({ app: electronApp }) => electronApp.getAppPath())
    // The whole point of this check is reading through app.asar rather than a
    // plain directory; assert that assumption explicitly so a future Electron
    // version, platform, or unpacked build fails loudly here instead of
    // silently checking the wrong location (and reporting a false pass).
    expect(appPath, `expected getAppPath() to resolve inside app.asar, got: ${appPath}`).toMatch(
      /app\.asar$/,
    )

    // The preset catalog is data now, not a TypeScript constant, so nothing
    // at compile time proves it reaches the package. A missing catalog would
    // otherwise ship as an app with an empty picker and no error anywhere.
    const presets = await app.evaluate(({ app: electronApp }) => {
      const { existsSync, readFileSync } = process.getBuiltinModule('node:fs')
      const { join } = process.getBuiltinModule('node:path')
      const file = join(electronApp.getAppPath(), 'assets', 'mcp-presets.json')
      if (!existsSync(file)) return { present: false, count: 0 }
      return { present: true, count: ((JSON.parse(readFileSync(file, 'utf8')) as { presets?: unknown[] }).presets ?? []).length }
    })
    expect(presets.present, 'assets/mcp-presets.json is missing from the package').toBe(true)
    expect(presets.count).toBeGreaterThan(0)

    const shipped = await app.evaluate(({ app: electronApp }) => {
      const { existsSync } = process.getBuiltinModule('node:fs')
      const { join } = process.getBuiltinModule('node:path')
      const dist = join(electronApp.getAppPath(), 'dist')
      return {
        preload: existsSync(join(dist, 'preload', 'settings.js')),
        renderer: existsSync(join(dist, 'renderer', 'settings.html')),
        // The startup surface is copied by its own step in build:renderer,
        // and a renderer file missing from that step produces no compile
        // error — the failure class this whole assertion exists for.
        startup:
          existsSync(join(dist, 'renderer', 'startup.html')) &&
          existsSync(join(dist, 'renderer', 'startup.js')) &&
          existsSync(join(dist, 'renderer', 'splash.css')) &&
          existsSync(join(dist, 'renderer', 'shell.html')) &&
          existsSync(join(dist, 'renderer', 'pane.html')) &&
          existsSync(join(dist, 'renderer', 'pane-bundle.js')) &&
          existsSync(join(dist, 'renderer', 'files.html')) &&
          existsSync(join(dist, 'renderer', 'files-bundle.js')) &&
          existsSync(join(dist, 'renderer', 'ts.worker.js')) &&
          existsSync(join(dist, 'preload', 'pane.js')) &&
          existsSync(join(dist, 'renderer', 'splash.png')) &&
          existsSync(join(dist, 'preload', 'startup.js')),
        // Copied by its own build step too, from another package's build
        // output: a build that skipped it would ship an app whose default
        // plugin can be installed from nowhere.
        plugin:
          existsSync(join(dist, 'bundled-plugins', 'dsh-desktop-pane', 'package.json')) &&
          existsSync(join(dist, 'bundled-plugins', 'dsh-desktop-pane', 'cordis.patch.yml')) &&
          existsSync(join(dist, 'bundled-plugins', 'dsh-desktop-pane', 'lib', 'index.js')) &&
          existsSync(join(dist, 'bundled-plugins', 'dsh-desktop-pane', 'lib', 'client.js')),
      }
    })
    expect(shipped).toEqual({ preload: true, renderer: true, startup: true, plugin: true })
  } finally {
    // Every assertion above sits between launch and close, and one of them —
    // the app.asar path check — is written to fail on a future Electron or
    // platform. Without this the failing run would leave the app, its harness
    // child, and the node-pty grandchildren alive: exactly the leak the final
    // assertion exists to catch.
    await app.close()
  }
  await new Promise((r) => setTimeout(r, 2000))

  expect(findLeakedChildren(marker)).toBe('')
})

/**
 * The panel comes back with a shell in it after its last tab is closed.
 *
 * Driven through the packaged app because the failure lived entirely in the
 * renderer, which starts its shell once at page load: every unit test of the
 * main process passed while the panel came back as a strip of chrome with
 * nothing in it.
 */
test('reopens the terminal panel with a shell in it', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-terminal-'))
  const dshHome = provisionDshHome()
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })
  try {
    const shell = await waitForWindowUrl(app, /shell\.html$/)
    const panel = await waitForWindowUrl(app, /terminal\.html$/)

    // Opened from the rail, the way it is opened in the app.
    await shell.click('#rail-terminal')
    await expect.poll(async () => await panel.locator('.terminal-tab').count(), { timeout: 30_000 }).toBe(1)

    // Closing the only tab takes the panel with it.
    await panel.click('.terminal-tab-close')
    await expect.poll(async () => await panel.locator('.terminal-tab').count(), { timeout: 15_000 }).toBe(0)

    // Reopening must start a shell rather than showing the empty strip: the
    // page has already run, so nothing else would.
    await shell.click('#rail-terminal')
    await expect.poll(async () => await panel.locator('.terminal-tab').count(), { timeout: 30_000 }).toBe(1)
  } finally {
    await app.close()
  }
})

/**
 * The seam beside the browser column is the thing that resizes it.
 *
 * A divider is not a view: it is the window's own page showing through an 8px
 * gap the views leave. Nothing in the layout arithmetic proves the gap is
 * actually reachable — a view laid a few pixels over it looks identical and
 * swallows every drag — so this grabs the seam in the running app and checks
 * the column moved. Fullscreen is covered because the window resizes by
 * animation there, which is where a stale divider place would show up.
 */
test('resizes the browser column by dragging its seam', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-divider-'))
  const dshHome = provisionDshHome()
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })

  /**
   * The editor column's bounds, as the main process has them.
   * @returns the pane view's bounds.
   */
  const editorBounds = async (): Promise<{ x: number; width: number }> =>
    await app.evaluate(({ BrowserWindow }) => {
      const [main] = BrowserWindow.getAllWindows().filter((each) => each.getContentSize()[0] > 800)
      const [, pane] = main.contentView.children
      return { x: pane.getBounds().x, width: pane.getBounds().width }
    })

  try {
    const shell = await waitForWindowUrl(app, /shell\.html$/)
    await shell.click('#rail-web')
    await expect.poll(async () => (await editorBounds()).width, { timeout: 30_000 }).toBeGreaterThan(0)

    for (const fullScreen of [false, true]) {
      if (fullScreen) {
        await app.evaluate(({ BrowserWindow }) => {
          const [main] = BrowserWindow.getAllWindows().filter((each) => each.getContentSize()[0] > 800)
          main.setFullScreen(true)
        })
        await expect
          .poll(async () => await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().some((each) => each.isFullScreen())), { timeout: 30_000 })
          .toBe(true)
      }

      // The grab target must sit exactly where the column starts, or someone
      // aiming at the seam they can see grabs nothing.
      const before = await editorBounds()
      const seam = await shell.locator('#divider-editor').boundingBox()
      expect(seam, 'the editor divider has no box to grab').not.toBeNull()
      expect(seam!.x + seam!.width, `divider is not against the column${fullScreen ? ' in fullscreen' : ''}`).toBe(before.x)

      await shell.mouse.move(seam!.x + seam!.width / 2, seam!.y + 200)
      await shell.mouse.down()
      await shell.mouse.move(seam!.x + seam!.width / 2 - 200, seam!.y + 200, { steps: 10 })
      await shell.mouse.up()

      await expect
        .poll(async () => (await editorBounds()).width, { timeout: 15_000 })
        .toBeGreaterThan(before.width + 100)
    }
  } finally {
    await app.close()
  }
})

/**
 * The View menu, read from the packaged app itself.
 *
 * Both halves need the real artifact: an accelerator exists only where a menu
 * item carries one, and `app.isPackaged` is false in every unit test, so the
 * DevTools omission cannot be proven anywhere but here.
 */
test('ships a shortcut for every pane and no DevTools', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-menu-'))
  const dshHome = provisionDshHome()
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })
  try {
    await waitForWindowUrl(app, /shell\.html$/)
    const items = await app.evaluate(({ Menu }) => {
      const view = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View')
      return (view?.submenu?.items ?? []).map((item) => ({
        label: item.label,
        role: item.role,
        accelerator: item.accelerator,
      }))
    })
    expect(items.filter((i) => (i.accelerator ?? '') !== '').map((i) => `${i.label ?? ''} ${i.accelerator ?? ''}`)).toEqual([
      'Toggle File Tree CmdOrCtrl+Alt+B',
      'Toggle Browser CmdOrCtrl+Alt+W',
      'Toggle Terminal CmdOrCtrl+Alt+J',
      'Actual Size CmdOrCtrl+0',
      'Zoom In CmdOrCtrl+Plus',
      'Zoom Out CmdOrCtrl+-',
    ])
    expect(items.map((i) => i.role)).not.toContain('toggleDevTools')
  } finally {
    await app.close()
  }
})

/**
 * The rail is inside the window it is placed in.
 *
 * `applyLayout` sends the rail's position in the window's own points, and the
 * page lays it out in CSS pixels. Those agree only at zoom 1 — and Chromium
 * persists zoom per origin, so one press of ⌘+ put the rail at x=1250 inside
 * a 1168-wide page, off its own right edge, and kept it there across every
 * relaunch. Nothing in the page's own numbers looked wrong: the rail reported
 * a correct box, a real background, and buttons with a real colour.
 *
 * Run against the real user profile, without a temporary `--user-data-dir`,
 * because a persisted zoom is exactly what a fresh profile does not have.
 */
test('places the rail inside the page, whatever the profile says about zoom', async () => {
  const app = await electron.launch({ executablePath: APP, env: { ...process.env } })
  try {
    const shell = await waitForWindowUrl(app, /shell\.html$/)
    const zoom = await app.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((each) => each.getContentSize()[0] > 800)
      return { level: main?.webContents.getZoomLevel(), content: main?.getContentSize()[0] }
    })
    expect(zoom.level, 'the window page is zoomed, so its layout no longer matches the window').toBe(0)

    const page = await shell.evaluate(() => {
      const rail = document.getElementById('rail')
      const box = rail?.getBoundingClientRect()
      return { viewport: window.innerWidth, right: box === undefined ? 0 : box.right }
    })
    expect(page.viewport, 'the page lays out at a different size from the window').toBe(zoom.content)
    expect(page.right, 'the rail runs past the right edge of its own page').toBeLessThanOrEqual(page.viewport)
  } finally {
    await app.close()
  }
})

/**
 * Launch the packaged app on a profile and a `$DSH_HOME` of the test's own.
 * @param label - names the temporary profile directory, for whoever finds it.
 * @returns the running app and the `$DSH_HOME` it was given.
 */
async function launchIsolated(label: string): Promise<{ app: ElectronApplication; dshHome: string }> {
  const userDataDir = mkdtempSync(join(tmpdir(), `dsh-desktop-${label}-`))
  const dshHome = provisionDshHome()
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })
  return { app, dshHome }
}

/**
 * The window is signed in to the harness, not showing its refusal.
 *
 * The first test above is satisfied by any loopback document that finishes
 * loading — and the harness's `authentication required` page is one. That is
 * how a build that dropped the launch token from the ready URL passed it:
 * the window opened, on the wrong page. These three facts are true only of a
 * session the harness actually admitted: it answered the document with 200
 * rather than 401, it moved the window off the token-bearing address onto the
 * clean one, and it left the cookie that every later request rides on.
 */
test('signs in to the harness rather than landing on its authentication error', async () => {
  const { app } = await launchIsolated('signin')
  try {
    const harness = await waitForWindowUrl(app, /^http:\/\/127\.0\.0\.1:\d+/)
    await harness.waitForLoadState('domcontentloaded', { timeout: 90_000 })

    await expect.poll(() => harness.url(), { timeout: 30_000 }).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
    const status = await harness.evaluate(
      () => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).responseStatus,
    )
    expect(status, 'the harness refused the page the window is showing').toBe(200)

    const cookies = await app.evaluate(
      async ({ session }, url) => (await session.defaultSession.cookies.get({ url })).length,
      harness.url(),
    )
    expect(cookies, 'the harness left no session cookie, so it did not admit this window').toBeGreaterThan(0)
  } finally {
    await app.close()
  }
})

/**
 * The pane plugin this app ships, at work inside the harness's own page.
 *
 * Everything here crosses into a page this app does not own, which is why
 * none of it can be proven anywhere else: the plugin's unit tests pass
 * against a stand-in for the harness, and what breaks it is the real one
 * changing. It has, twice in one harness release — the message box stopped
 * being a `<textarea>`, and the session list stopped saying which session is
 * open — and both times every unit test stayed green while the feature did
 * nothing at all, with no error anywhere.
 */
test('gets its own pane plugin into the harness page, where Add to Chat and the tree depend on it', async () => {
  const { app, dshHome } = await launchIsolated('plugin')
  try {
    // From the start: the plugin reports the open session's project as soon
    // as the harness page has one, and a listener added later would miss it.
    await app.evaluate(({ ipcMain }) => {
      const seen: string[] = []
      ;(globalThis as { reportedWorkspaces?: string[] }).reportedWorkspaces = seen
      ipcMain.on('harness:workspace', (_event, cwd: string) => seen.push(cwd))
    })

    const harness = await waitForWindowUrl(app, /^http:\/\/127\.0\.0\.1:\d+/)
    const composer = harness.locator('[data-composer-input]')
    await composer.waitFor({ timeout: 120_000 })

    // Installed from the package, at the version the package carries — not
    // fetched from a registry, which has no such version to give.
    const bundled = await app.evaluate(({ app: electronApp }) => {
      const { existsSync, readFileSync } = process.getBuiltinModule('node:fs')
      const { join } = process.getBuiltinModule('node:path')
      const directory = join(electronApp.getAppPath(), 'dist', 'bundled-plugins', 'dsh-desktop-pane')
      if (!existsSync(join(directory, 'lib', 'client.js'))) return undefined
      return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name: string; version: string }
    })
    expect(bundled, 'the pane plugin is missing from the package').toBeDefined()
    const configured = (
      JSON.parse(readFileSync(join(dshHome, 'desktop.json'), 'utf8')) as { plugins?: { spec: string; version?: string }[] }
    ).plugins?.find((entry) => entry.spec.startsWith(`${bundled!.name}@`))
    expect(configured).toEqual({ spec: `${bundled!.name}@${bundled!.version}`, version: bundled!.version })

    const served = await harness.evaluate(
      (name) =>
        performance
          .getEntriesByType('resource')
          .filter((entry) => entry.name.includes(name))
          .map((entry) => (entry as PerformanceResourceTiming).responseStatus),
      bundled!.name,
    )
    expect(served, 'the harness never served the plugin’s browser half to its page').toEqual([200])

    // The project of the session the harness has open reaches main, and it
    // is one the harness itself has on record — which is what the tree needs
    // before it will show anything.
    await expect
      .poll(
        async () =>
          await app.evaluate(() => (globalThis as { reportedWorkspaces?: string[] }).reportedWorkspaces ?? []),
        { timeout: 30_000 },
      )
      .not.toEqual([])
    const reported = await app.evaluate(() => (globalThis as { reportedWorkspaces?: string[] }).reportedWorkspaces ?? [])
    // Polled, and tolerant of a file that is not there yet: the harness opens
    // the session before it has finished writing the workspace down.
    const knownWorkspaces = (): string[] => {
      try {
        const registry = JSON.parse(readFileSync(join(dshHome, 'storages', 'workspace.json'), 'utf8')) as {
          tables?: { workspaces?: Record<string, { path: string }> }
        }
        return Object.values(registry.tables?.workspaces ?? {}).map((workspace) => workspace.path)
      } catch {
        return []
      }
    }
    await expect.poll(knownWorkspaces, { timeout: 15_000 }).toContain(reported[0])

    // Add to Chat, as main sends it when the tree's menu item is chosen. Sent
    // only now: the page is told once, and a plugin that had not yet started
    // listening would never hear it. Its report above is the sign that it has
    // — it starts listening for this before it reports anything.
    // Send is disabled on an empty draft, so its state is the editor's own
    // account of what it holds — which text written straight onto the element
    // would not change, however right the element then looked.
    const send = harness.getByRole('button', { name: 'Send message' })
    await expect(send).toBeDisabled()
    await app.evaluate(({ webContents }) => {
      // The harness's page, found by what it shows rather than by where its
      // view sits among the window's others.
      const page = webContents.getAllWebContents().find((each) => /^http:\/\/127\.0\.0\.1:\d+/.test(each.getURL()))
      page?.send('harness:add-to-chat', { path: '/p/demo/notes.md', directory: false })
    })
    await expect
      .poll(async () => await composer.textContent(), { timeout: 15_000 })
      .toBe('/p/demo/notes.md ')
    await expect(send).toBeEnabled()

    const shell = await waitForWindowUrl(app, /shell\.html$/)
    const files = await waitForWindowUrl(app, /files\.html$/)
    await shell.click('#rail-files')
    await expect
      .poll(async () => await files.evaluate(() => document.getElementById('files-empty')?.hidden), { timeout: 15_000 })
      .toBe(true)
  } finally {
    await app.close()
  }
})

/**
 * This app's own pages follow the harness's Appearance setting.
 *
 * Read from the harness profile, which is where harness 0.3 keeps it; the
 * app once read a `settings.yaml` the harness has since stopped writing, and
 * followed nothing while every page went on looking plausible in whichever
 * theme the machine happened to be in.
 *
 * The setting is written the way the harness writes it — a new file renamed
 * over the old — and written twice, because a watch on the file itself
 * reports the first replacement and then follows the file that is gone.
 */
test('follows the harness theme from its profile, through more than one change', async () => {
  const { app, dshHome } = await launchIsolated('theme')
  try {
    // The harness window means the harness has started, and with it the
    // profile this writes to.
    await waitForWindowUrl(app, /^http:\/\/127\.0\.0\.1:\d+/)
    const shell = await waitForWindowUrl(app, /shell\.html$/)
    const pageIsDark = async (): Promise<boolean> =>
      await shell.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))
    const machineIsDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors)

    // Nothing set yet: `system`, so the page shows what the machine shows.
    await expect.poll(pageIsDark, { timeout: 30_000 }).toBe(machineIsDark)

    const profile = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
    // A profile with nothing set is its header comment and a bare `[]`. Rows
    // cannot follow that — it is already a complete, empty list — so it comes
    // out if it is there, as it does when the harness writes its first row.
    const rows = readFileSync(profile, 'utf8').replace(/^\[\]\s*$/m, '')
    const setTheme = (preference: string): void => {
      const row = `- id: ui-theme\n  name: "@deepseek-ai/dsh-client-ui-theme"\n  config:\n    preference: ${preference}\n`
      writeFileSync(`${profile}.next`, `${rows}${row}`)
      renameSync(`${profile}.next`, profile)
    }

    // Whichever the machine is not, so the change cannot pass by coincidence.
    setTheme(machineIsDark ? 'light' : 'dark')
    await expect.poll(pageIsDark, { timeout: 15_000 }).toBe(!machineIsDark)
    setTheme(machineIsDark ? 'dark' : 'light')
    await expect.poll(pageIsDark, { timeout: 15_000 }).toBe(machineIsDark)
  } finally {
    await app.close()
  }
})

/** The stand-in launcher and engine; see their own headers. */
const FAKE_LAUNCHER = join(__dirname, 'fixtures', 'fake-engine-launcher.mjs')
const FAKE_ENGINE = join(__dirname, 'fixtures', 'fake-engine.mjs')

/**
 * A `$DSH_HOME` whose default model answers from a local engine on a port of
 * the test's own, started by the stand-in launcher.
 *
 * Never port 8080 and never a real launcher: a machine that runs these tests
 * may have a real engine there, in use, and a test must be unable to start,
 * stop or even ask it anything.
 * @returns the home, the engine's port, and the directory the stand-ins record what they did in.
 */
async function provisionEngineHome(): Promise<{ dshHome: string; port: number; state: string }> {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as { port: number }
      probe.close(() => resolve(free))
    })
  })
  const dshHome = provisionDshHome()
  const state = join(dshHome, 'engine-state')
  mkdirSync(state)
  const configFile = join(dshHome, 'desktop.json')
  const config = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>
  // Run through node rather than as a script of its own, so the fixture needs
  // no executable bit to survive a checkout.
  config.localEngine = { launcher: process.execPath, args: [FAKE_LAUNCHER, String(port), state], port }
  writeFileSync(configFile, `${JSON.stringify(config, undefined, 2)}\n`)
  appendFileSync(
    join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
    '- id: llm-pi-ai\n  config:\n    providers:\n      test-engine:\n        api: openai-completions\n' +
      `        baseURL: http://127.0.0.1:${port}/v1\n        models:\n          - id: test-model\n            name: Test Model\n` +
      '- id: agent-default-model\n  config:\n    provider: test-engine\n    model: test-model\n',
  )
  return { dshHome, port, state }
}

/**
 * How many times the stand-in launcher has been run.
 * @param state - the stand-ins' state directory.
 * @returns the number of runs recorded.
 */
function launches(state: string): number {
  try {
    return readFileSync(join(state, 'launches.log'), 'utf8').split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}

/**
 * Stop the stand-in engine, as something outside the app would.
 * @param state - the stand-ins' state directory.
 */
function stopEngine(state: string): void {
  try {
    process.kill(Number(readFileSync(join(state, 'engine.pid'), 'utf8')), 'SIGTERM')
  } catch {
    // Never started, or already gone.
  }
}

/**
 * The notice strip as the window's page shows it, and whether the views have made room for it.
 * @param app - the launched application.
 * @param shell - the window's own page.
 * @returns what the strip says, and how far short of the window's height the harness view stops.
 */
async function noticeState(app: ElectronApplication, shell: Page): Promise<{ showing: boolean; text: string; detail: string; action: string; room: number }> {
  const strip = await shell.evaluate(() => {
    const notice = document.getElementById('notice')
    const action = document.getElementById('notice-action')
    return {
      showing: notice?.hidden === false,
      text: document.getElementById('notice-text')?.textContent ?? '',
      detail: document.getElementById('notice-detail')?.textContent ?? '',
      action: action?.hidden === false ? (action.textContent ?? '') : '',
    }
  })
  const room = await app.evaluate(({ BrowserWindow }) => {
    const [main] = BrowserWindow.getAllWindows().filter((each) => each.getContentSize()[0] > 800)
    const [harness] = main.contentView.children
    return main.getContentSize()[1] - (harness.getBounds().y + harness.getBounds().height)
  })
  return { ...strip, room }
}

/**
 * The app looks after the local engine its default model answers from.
 *
 * The harness reports a model server that is not running as a failed request
 * — a connection error, with nothing to say that the cause is a server nobody
 * started. This walks the three things the app does about it, against a
 * stand-in engine: it starts the engine at launch; when the engine goes away
 * mid-session it says so in its own strip, makes room for the strip, and does
 * not start the engine again by itself; and when starting fails it shows the
 * launcher's own reason.
 */
test('starts the local model engine at launch, and says so when it cannot be reached', async () => {
  test.setTimeout(180_000)
  const { dshHome, state } = await provisionEngineHome()
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-engine-'))
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })
  try {
    const shell = await waitForWindowUrl(app, /shell\.html$/)
    const notice = async () => await noticeState(app, shell)

    // At launch: the engine was down, so the launcher was run — once — and
    // with the engine up there is nothing to say and no room taken.
    await expect.poll(() => launches(state), { timeout: 60_000 }).toBe(1)
    await expect.poll(async () => existsSync(join(state, 'engine.pid')), { timeout: 15_000 }).toBe(true)
    await expect.poll(notice, { timeout: 20_000 }).toMatchObject({ showing: false, room: 0 })

    // The engine goes away while the app runs. The app says so, names the
    // model, offers to start it, and lays every view out above the strip —
    // and does not run the launcher again unasked.
    stopEngine(state)
    await expect.poll(notice, { timeout: 30_000 }).toMatchObject({
      showing: true,
      text: 'The local model engine is not running, so Test Model cannot answer.',
      action: 'Start engine',
      room: 36,
    })
    await new Promise((resolve) => setTimeout(resolve, 6000))
    expect(launches(state)).toBe(1)

    // Asked to, it starts the engine, and the strip goes with the problem.
    await shell.click('#notice-action')
    await expect.poll(() => launches(state), { timeout: 20_000 }).toBe(2)
    await expect.poll(notice, { timeout: 30_000 }).toMatchObject({ showing: false, room: 0 })

    // A start that fails: the strip gives the launcher's own reason.
    writeFileSync(join(state, 'fail'), '')
    stopEngine(state)
    await expect.poll(notice, { timeout: 30_000 }).toMatchObject({ showing: true, action: 'Start engine' })
    await shell.click('#notice-action')
    await expect.poll(notice, { timeout: 30_000 }).toMatchObject({
      showing: true,
      text: 'The local model engine did not start, so Test Model cannot answer.',
      action: 'Try again',
      room: 36,
    })
    expect((await notice()).detail).toMatch(/ reported: memory budget exceeded: need ~66 GB, 12 GB free$/)

    // Closed by the user, it stays closed while the problem is the same one,
    // and gives the room back.
    await shell.click('#notice-close')
    await expect.poll(notice, { timeout: 10_000 }).toMatchObject({ showing: false, room: 0 })
    await new Promise((resolve) => setTimeout(resolve, 6000))
    expect(await notice()).toMatchObject({ showing: false, room: 0 })
  } finally {
    await app.close()
    stopEngine(state)
  }
})

// reason: the engine outlives the app by design, and other programs use it.
// A launcher starts the engine in its own process group, where it stays — so
// the app runs the launcher in a group apart from its own, and an engine it
// started is still there after the app has gone, however the app went.
test('leaves the engine it started running when the app quits', async () => {
  const { dshHome, state } = await provisionEngineHome()
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-engine-quit-'))
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })
  /** Whether the stand-in engine's process exists. */
  const engineAlive = (): boolean => {
    try {
      process.kill(Number(readFileSync(join(state, 'engine.pid'), 'utf8')), 0)
      return true
    } catch {
      return false
    }
  }
  try {
    await waitForWindowUrl(app, /shell\.html$/)
    await expect.poll(() => launches(state), { timeout: 60_000 }).toBe(1)
    await expect.poll(engineAlive, { timeout: 15_000 }).toBe(true)
    // The launcher's output is kept where a failure can be read back from.
    expect(readFileSync(join(userDataDir, 'runtime', 'engine-launcher.log'), 'utf8')).toContain('engine healthy')
    await app.close()
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect(engineAlive(), 'the engine went down with the app').toBe(true)
  } finally {
    await app.close().catch(() => {})
    stopEngine(state)
  }
})

// reason: the engine is shared — other sessions on the machine use it — and
// running the launcher against one that is already up is at best noise.
test('leaves a local model engine that is already running alone', async () => {
  const { dshHome, port, state } = await provisionEngineHome()
  spawn(process.execPath, [FAKE_ENGINE, String(port), state], { detached: true, stdio: 'ignore' }).unref()
  await expect.poll(() => existsSync(join(state, 'engine.pid')), { timeout: 10_000 }).toBe(true)
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-engine-up-'))
  const app = await electron.launch({
    executablePath: APP,
    args: [`--user-data-dir=${userDataDir}`],
    env: { ...process.env, DSH_HOME: dshHome },
  })
  try {
    const shell = await waitForWindowUrl(app, /shell\.html$/)
    await waitForWindowUrl(app, /^http:\/\/127\.0\.0\.1:\d+/)
    // Long enough for the launch-time look and two of the regular ones.
    await new Promise((resolve) => setTimeout(resolve, 12_000))
    expect(launches(state)).toBe(0)
    expect(await noticeState(app, shell)).toMatchObject({ showing: false, room: 0 })
  } finally {
    await app.close()
    stopEngine(state)
  }
})

// reason: without the executable bit every terminal fails with a bare
// `posix_spawnp failed.`, and the mode npm leaves it in is not executable.
test('ships a pty helper the app may actually execute', () => {
  expect(existsSync(SPAWN_HELPER), `${SPAWN_HELPER} is missing from the packaged app`).toBe(true)
  expect(statSync(SPAWN_HELPER).mode & 0o111, 'spawn-helper is not executable').not.toBe(0)
})
