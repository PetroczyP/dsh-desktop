import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { managedDir, managedStagingDir } from './harness-source'
import { packageDirIn, pluginInstallMarker } from './plugin-entries'

/**
 * A plugin this app ships a copy of.
 *
 * The desktop pane plugin is half of this app: its browser side is what puts
 * a file into the harness's message box and tells the tree which project is
 * open, and it has to move with the harness's page the way the rest of this
 * app does. Installing it from a registry would tie every such fix to
 * publishing a package first, so the app carries the build made from its own
 * `plugin/` directory and installs that.
 */
export interface BundledPlugin {
  /** The package name, as in the plugin's own `package.json`. */
  package: string
  /** The version this build carries. */
  version: string
  /** The directory holding the built package, inside this app. */
  directory: string
}

/** Records which build's files a managed directory holds; see `installBundledPlugin`. */
const STAMP_FILE = '.bundled-by-dsh-desktop'

/**
 * Where this build keeps the plugins it ships.
 *
 * Beside the compiled main process, so it is packaged with it — inside
 * `app.asar` once packaged, which is why nothing here hands this directory to
 * the harness: only Electron's own `fs` can read an archive, and the harness
 * is a separate process. The files are copied out instead.
 * @returns the directory, which `npm run build:plugin` fills.
 */
export function bundledPluginsRoot(): string {
  return join(__dirname, '..', 'bundled-plugins')
}

/**
 * The plugins found in a bundle directory.
 *
 * A subdirectory counts only if its `package.json` names a package and a
 * version; anything else is skipped rather than failing, since a build with
 * no bundle at all must still start — it simply ships no plugin of its own.
 * @param root - the bundle directory.
 * @returns one entry per well-formed package, in directory order.
 */
export function readBundledPlugins(root: string = bundledPluginsRoot()): BundledPlugin[] {
  let names: string[]
  try {
    names = readdirSync(root).sort()
  } catch {
    return []
  }
  const plugins: BundledPlugin[] = []
  for (const name of names) {
    const directory = join(root, name)
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
        name?: unknown
        version?: unknown
      }
      if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') continue
      plugins.push({ package: manifest.name, version: manifest.version, directory })
    } catch {
      // Not a package: a stray file, or a manifest that does not parse.
    }
  }
  return plugins
}

/**
 * Every file under a directory, as paths relative to it.
 *
 * Walked by hand with `readdirSync` and `statSync` rather than `fs.cpSync` or
 * a recursive `readdir`: those are the calls Electron's archive support
 * covers, and the source here is inside `app.asar` in a packaged build.
 * @param directory - the directory to walk.
 * @param prefix - the path so far, for recursion.
 * @returns relative file paths, sorted, with `/` separators.
 */
function listFiles(directory: string, prefix = ''): string[] {
  const files: string[] = []
  for (const name of readdirSync(join(directory, prefix)).sort()) {
    const relative = prefix === '' ? name : `${prefix}/${name}`
    if (statSync(join(directory, relative)).isDirectory()) files.push(...listFiles(directory, relative))
    else files.push(relative)
  }
  return files
}

/**
 * A fingerprint of a bundled plugin's files.
 *
 * Covers each file's path and bytes, so it changes whenever the build does —
 * including when the plugin is rebuilt without its version being raised,
 * which is every build made while working on it.
 * @param directory - the bundled package's directory.
 * @returns a hex digest.
 */
export function bundleDigest(directory: string): string {
  const hash = createHash('sha256')
  for (const file of listFiles(directory)) {
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(join(directory, file)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Put a bundled plugin where an installed one lives.
 *
 * The destination is the same managed directory `npm install` would have
 * filled for this package and version, laid out the same way, so everything
 * downstream — the installed check, the link by package name, the loadability
 * probe — treats it as any other installed plugin and needs no second path.
 *
 * Skipped when the directory already holds these exact files. Otherwise the
 * copy is staged beside the destination and renamed into place, for the
 * reason `managedStagingDir` gives: a copy interrupted halfway must not leave
 * something that passes for an install.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @param plugin - the bundled plugin.
 * @returns whether files were written; false when the install was current.
 */
export function installBundledPlugin(dshHome: string, plugin: BundledPlugin): boolean {
  const destination = managedDir(dshHome, plugin.package, plugin.version)
  const digest = bundleDigest(plugin.directory)
  const stamp = join(destination, STAMP_FILE)
  try {
    if (
      existsSync(pluginInstallMarker(destination, plugin.package)) &&
      readFileSync(stamp, 'utf8').trim() === digest
    ) {
      return false
    }
  } catch {
    // No stamp: installed from a registry, or by a build that left none.
  }

  const staging = managedStagingDir(dshHome, plugin.package, plugin.version)
  rmSync(staging, { recursive: true, force: true })
  try {
    const packageDir = packageDirIn(staging, plugin.package)
    for (const file of listFiles(plugin.directory)) {
      const target = join(packageDir, file)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, readFileSync(join(plugin.directory, file)))
    }
    writeFileSync(join(staging, STAMP_FILE), `${digest}\n`)
    // Only now, with the replacement complete on disk beside it.
    rmSync(destination, { recursive: true, force: true })
    renameSync(staging, destination)
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
  return true
}

/**
 * Install every plugin this build ships, ahead of anything that reads the
 * installed set.
 *
 * Best-effort per plugin: one that cannot be written is left as it was, and
 * the launch's own check then reports it not installed and repairs it through
 * `bundledPluginFor`, where the failure has somewhere to be shown.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @param plugins - the plugins to install; defaults to this build's own.
 */
export function ensureBundledPlugins(dshHome: string, plugins: BundledPlugin[] = readBundledPlugins()): void {
  for (const plugin of plugins) {
    try {
      installBundledPlugin(dshHome, plugin)
    } catch {
      // Reported by the launch's own check; see above.
    }
  }
}

/**
 * The bundled plugin that satisfies a requested package and version, if any.
 *
 * A request for the version this build carries is the plain case. A request
 * with no version, or for `latest`, is answered from the bundle too: for a
 * plugin this app ships, the app's own build is the current one, whatever a
 * registry lists under that name. Any other version is someone asking for
 * that version on purpose, and is left to the registry.
 * @param pkg - the package name.
 * @param version - the requested version or dist-tag.
 * @param plugins - the bundle; defaults to this build's own.
 * @returns the bundled plugin, or undefined when the registry should answer.
 */
export function bundledPluginFor(
  pkg: string,
  version: string,
  plugins: BundledPlugin[] = readBundledPlugins(),
): BundledPlugin | undefined {
  const bundled = plugins.find((plugin) => plugin.package === pkg)
  if (bundled === undefined) return undefined
  return version === '' || version === 'latest' || version === bundled.version ? bundled : undefined
}
