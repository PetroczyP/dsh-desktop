// Put the built pane plugin where the app carries it: `dist/bundled-plugins/`.
//
// The app installs this copy into `$DSH_HOME` at launch rather than fetching
// the plugin from a registry (see `src/main/bundled-plugins.ts`), so a fix to
// the plugin ships with the app that needs it. `dist/` is what electron-builder
// packages, which is how the copy ends up inside the .app.
//
// Only what a harness loads is copied: the manifest, the bundle patch, and the
// two built halves. The manifest is cut down to the fields that describe the
// package to a loader — its scripts and dev dependencies describe how to
// build it, which is this repository's business and nobody else's.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const SOURCE = join(ROOT, 'plugin')
const DESTINATION = join(ROOT, 'dist', 'bundled-plugins', 'dsh-desktop-pane')

/** Manifest fields a harness, or this app's own checks, read from an installed plugin. */
const MANIFEST_FIELDS = ['name', 'version', 'description', 'license', 'type', 'main', 'exports', 'dsh', 'engines']

/** Built files, relative to the plugin directory. Missing ones fail the build. */
const FILES = ['cordis.patch.yml', 'lib/index.js', 'lib/client.js', 'lib/client.js.map']

for (const file of FILES) {
  if (!existsSync(join(SOURCE, file))) {
    console.error(`bundle-plugin: plugin/${file} is missing — run \`npm --prefix plugin run build\` first.`)
    process.exit(1)
  }
}

const manifest = JSON.parse(readFileSync(join(SOURCE, 'package.json'), 'utf8'))
const shipped = Object.fromEntries(MANIFEST_FIELDS.filter((field) => field in manifest).map((field) => [field, manifest[field]]))

rmSync(DESTINATION, { recursive: true, force: true })
mkdirSync(join(DESTINATION, 'lib'), { recursive: true })
writeFileSync(join(DESTINATION, 'package.json'), `${JSON.stringify(shipped, undefined, 2)}\n`)
for (const file of FILES) cpSync(join(SOURCE, file), join(DESTINATION, file))

console.log(`bundle-plugin: ${manifest.name}@${manifest.version} -> dist/bundled-plugins/dsh-desktop-pane`)
