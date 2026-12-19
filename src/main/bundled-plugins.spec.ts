import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  bundleDigest,
  bundledPluginFor,
  ensureBundledPlugins,
  installBundledPlugin,
  readBundledPlugins,
  type BundledPlugin,
} from './bundled-plugins'
import { managedDir, managedStagingDir } from './harness-source'
import { DESKTOP_PANE } from './plugin-defaults'
import { packageDirIn, parseSpec, pluginInstallMarker, pluginStatus } from './plugin-entries'
import { checkPackageLoadable } from './runtime-files'

const PKG = '@onetest/dsh-desktop-pane'

let root: string
let dshHome: string

/**
 * Write a built plugin the way `npm run build:plugin` lays one out.
 * @param files - extra or replacement files, by relative path.
 * @param version - the version in its manifest.
 * @returns the plugin as `readBundledPlugins` would describe it.
 */
function bundle(files: Record<string, string> = {}, version = '0.3.0'): BundledPlugin {
  const directory = join(root, 'dsh-desktop-pane')
  rmSync(directory, { recursive: true, force: true })
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name: PKG, version, type: 'module', main: 'lib/index.js', dsh: { client: { platform: 'web' } } }),
    'cordis.patch.yml': "- insert:\n    - id: desktop-pane\n      name: '@onetest/dsh-desktop-pane'\n",
    'lib/index.js': 'export function apply() {}\n',
    'lib/client.js': '/* browser half */\n',
    ...files,
  }
  for (const [relative, text] of Object.entries(all)) {
    mkdirSync(dirname(join(directory, relative)), { recursive: true })
    writeFileSync(join(directory, relative), text)
  }
  return { package: PKG, version, directory }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-bundle-'))
  dshHome = mkdtempSync(join(tmpdir(), 'dsh-home-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(dshHome, { recursive: true, force: true })
})

describe('readBundledPlugins', () => {
  it('describes each built plugin by the name and version in its own manifest', () => {
    const plugin = bundle()
    expect(readBundledPlugins(root)).toEqual([plugin])
  })

  it('skips what is not a package, rather than failing the launch over it', () => {
    bundle()
    writeFileSync(join(root, 'README.txt'), 'not a plugin')
    mkdirSync(join(root, 'half-built'))
    mkdirSync(join(root, 'unparsable'))
    writeFileSync(join(root, 'unparsable', 'package.json'), '{')
    mkdirSync(join(root, 'nameless'))
    writeFileSync(join(root, 'nameless', 'package.json'), JSON.stringify({ version: '1.0.0' }))
    expect(readBundledPlugins(root).map((plugin) => plugin.package)).toEqual([PKG])
  })

  it('reports nothing for a build that carries no bundle', () => {
    expect(readBundledPlugins(join(root, 'absent'))).toEqual([])
  })
})

describe('installBundledPlugin', () => {
  it('lays the plugin out where an installed one lives, file for file', () => {
    const plugin = bundle()
    expect(installBundledPlugin(dshHome, plugin)).toBe(true)
    const installed = packageDirIn(managedDir(dshHome, PKG, '0.3.0'), PKG)
    expect(readFileSync(join(installed, 'lib', 'client.js'), 'utf8')).toBe('/* browser half */\n')
    expect(readFileSync(join(installed, 'cordis.patch.yml'), 'utf8')).toContain('desktop-pane')
    expect(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))).toMatchObject({ name: PKG, version: '0.3.0' })
  })

  // reason: this is what lets the rest of the app treat it as any installed
  // plugin — no second code path for "the one that came with the app".
  it('is then reported ready by the same check a registry install goes through', () => {
    installBundledPlugin(dshHome, bundle())
    const status = pluginStatus({ exists: existsSync } as never, dshHome, { spec: `${PKG}@0.3.0`, version: '0.3.0' })
    expect(status).toMatchObject({ kind: 'ready', package: PKG })
  })

  // reason: a registry install brings a plugin's dependencies with it and this
  // copy does not, so the plugin must need none for the boot to keep it.
  it('is loadable from where it lands, with nothing installed beside it', () => {
    installBundledPlugin(dshHome, bundle())
    expect(checkPackageLoadable(PKG, managedDir(dshHome, PKG, '0.3.0'))).toBeUndefined()
  })

  it('writes nothing when the files there are already this build’s', () => {
    const plugin = bundle()
    installBundledPlugin(dshHome, plugin)
    const marker = pluginInstallMarker(managedDir(dshHome, PKG, '0.3.0'), PKG)
    const before = statSync(marker).ino
    expect(installBundledPlugin(dshHome, plugin)).toBe(false)
    expect(statSync(marker).ino).toBe(before)
  })

  // reason: while the plugin is being worked on it is rebuilt many times at
  // one version, and each rebuild has to reach the harness.
  it('replaces the files when the build changed without its version changing', () => {
    installBundledPlugin(dshHome, bundle())
    expect(installBundledPlugin(dshHome, bundle({ 'lib/client.js': '/* fixed */\n' }))).toBe(true)
    const installed = packageDirIn(managedDir(dshHome, PKG, '0.3.0'), PKG)
    expect(readFileSync(join(installed, 'lib', 'client.js'), 'utf8')).toBe('/* fixed */\n')
  })

  it('removes a file the new build no longer has', () => {
    installBundledPlugin(dshHome, bundle({ 'lib/old.js': 'gone next build\n' }))
    installBundledPlugin(dshHome, bundle())
    const installed = packageDirIn(managedDir(dshHome, PKG, '0.3.0'), PKG)
    expect(existsSync(join(installed, 'lib', 'old.js'))).toBe(false)
  })

  it('takes over a directory a registry install left, which carries no record of this app', () => {
    const destination = managedDir(dshHome, PKG, '0.3.0')
    const installed = packageDirIn(destination, PKG)
    mkdirSync(join(installed, 'lib'), { recursive: true })
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: PKG, version: '0.3.0' }))
    writeFileSync(join(installed, 'lib', 'client.js'), '/* from somewhere else */\n')
    expect(installBundledPlugin(dshHome, bundle())).toBe(true)
    expect(readFileSync(join(installed, 'lib', 'client.js'), 'utf8')).toBe('/* browser half */\n')
  })

  it('leaves no staging directory behind', () => {
    installBundledPlugin(dshHome, bundle())
    expect(existsSync(managedStagingDir(dshHome, PKG, '0.3.0'))).toBe(false)
    expect(readdirSync(dirname(managedDir(dshHome, PKG, '0.3.0')))).toHaveLength(1)
  })

  it('clears a staging directory an interrupted copy left, instead of building on it', () => {
    const staging = managedStagingDir(dshHome, PKG, '0.3.0')
    mkdirSync(join(staging, 'node_modules', 'residue'), { recursive: true })
    installBundledPlugin(dshHome, bundle())
    expect(existsSync(join(managedDir(dshHome, PKG, '0.3.0'), 'node_modules', 'residue'))).toBe(false)
  })
})

describe('bundleDigest', () => {
  it('is the same for the same files', () => {
    const first = bundleDigest(bundle().directory)
    expect(bundleDigest(bundle().directory)).toBe(first)
  })

  it('changes with a file’s contents, and with a file’s name', () => {
    const base = bundleDigest(bundle().directory)
    expect(bundleDigest(bundle({ 'lib/client.js': '/* fixed */\n' }).directory)).not.toBe(base)
    expect(bundleDigest(bundle({ 'lib/extra.js': '' }).directory)).not.toBe(base)
  })
})

describe('ensureBundledPlugins', () => {
  it('installs each plugin the build carries', () => {
    ensureBundledPlugins(dshHome, [bundle()])
    expect(existsSync(pluginInstallMarker(managedDir(dshHome, PKG, '0.3.0'), PKG))).toBe(true)
  })

  // reason: it runs on the way to the boot, which must happen whatever state
  // the bundle is in — the launch's own check reports what is missing.
  it('does not throw when one cannot be read', () => {
    expect(() => ensureBundledPlugins(dshHome, [{ package: PKG, version: '0.3.0', directory: join(root, 'absent') }])).not.toThrow()
  })
})

describe('bundledPluginFor', () => {
  it('answers a request for the version the build carries', () => {
    const plugin = bundle()
    expect(bundledPluginFor(PKG, '0.3.0', [plugin])).toBe(plugin)
  })

  it.each(['', 'latest'])('answers an unpinned request (%j), whatever a registry lists under the name', (version) => {
    const plugin = bundle()
    expect(bundledPluginFor(PKG, version, [plugin])).toBe(plugin)
  })

  it('leaves a request for some other version to the registry', () => {
    expect(bundledPluginFor(PKG, '0.2.2', [bundle()])).toBeUndefined()
  })

  it('leaves a package it does not carry to the registry', () => {
    expect(bundledPluginFor('dsh-project-mcp-bridge', '0.2.1', [bundle()])).toBeUndefined()
  })
})

// The two places that name the pane plugin's version must agree, or the app
// asks a registry for a version only this repository builds.
describe('the pane plugin this repository builds', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugin', 'package.json'), 'utf8')) as {
    name: string
    version: string
    private?: boolean
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
  }

  it('is the one the app installs by default, at the version it is built at', () => {
    expect(parseSpec(DESKTOP_PANE)).toEqual({ package: manifest.name, pinnedVersion: manifest.version })
  })

  // reason: `installBundledPlugin` copies the package and nothing else, and
  // the boot drops a plugin whose declared dependencies do not resolve.
  it('declares nothing that would have to be installed beside it', () => {
    expect(manifest.dependencies ?? {}).toEqual({})
    expect(manifest.peerDependencies ?? {}).toEqual({})
  })

  it('cannot be published by accident', () => {
    expect(manifest.private).toBe(true)
  })
})
