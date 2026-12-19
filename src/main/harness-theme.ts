import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_SCHEMA, load, Type } from 'js-yaml'
import { PROFILE } from './harness-source'

/** What the harness's Appearance row stores. */
export type ThemePreference = 'light' | 'dark' | 'system'

/** The id of the harness entry that owns the theme, and the name of its settings section. */
const THEME_ENTRY = 'ui-theme'

/**
 * The harness profile's patch layer, where the harness keeps its settings.
 *
 * Since harness 0.3 every settings section is a row of this document: a
 * top-level list of `{ id, name, config }` entries, the theme's being the one
 * whose `id` is `ui-theme`. The profile is the one this app boots the harness
 * with, so it is the one whose Appearance row the user is looking at.
 *
 * Read, never written: the preference belongs to the harness's Appearance
 * row, and this app follows it rather than offering a second control for the
 * same thing.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @returns the absolute `cordis.patch.yml` path of this app's profile.
 */
export function profilePatchPath(dshHome: string): string {
  return join(dshHome, 'profiles', PROFILE, 'cordis.patch.yml')
}

/**
 * The settings document of harness 0.2 and earlier.
 *
 * A map of sections, the theme's under `ui-theme`. Harness 0.3 imports it
 * into the profile on first start and renames it out of the way, so it exists
 * only under a harness that still reads it — which is the one case it is
 * consulted for.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @returns the absolute `settings.yaml` path.
 */
export function settingsPath(dshHome: string): string {
  return join(dshHome, 'settings.yaml')
}

/**
 * The documents that can hold the theme, as a directory and a file name each.
 *
 * Given apart because that is how they have to be watched. The harness
 * replaces a settings document rather than writing into it, and a watch on
 * the file itself follows the file that was replaced, not the one that took
 * its place — so it reports the first change and none after. A watch on the
 * directory, filtered by name, survives that.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @returns each document's directory and file name, newest location first.
 */
export function themeDocuments(dshHome: string): { directory: string; file: string }[] {
  return [
    { directory: join(dshHome, 'profiles', PROFILE), file: 'cordis.patch.yml' },
    { directory: dshHome, file: 'settings.yaml' },
  ]
}

/**
 * A YAML schema that reads past tags it does not know.
 *
 * The profile patch is the user's to edit and may carry `!!js` expressions,
 * which only the harness's own loader evaluates. js-yaml refuses a document
 * with an unknown tag outright, and one such row anywhere in the file would
 * cost this app the theme row beside it. A tagged value is read as nothing,
 * which is all this app ever needs it to be.
 */
const TOLERANT = DEFAULT_SCHEMA.extend(
  (['scalar', 'sequence', 'mapping'] as const).flatMap((kind) =>
    ['!', 'tag:yaml.org,2002:js'].map((tag) => new Type(tag, { kind, multi: true, construct: () => undefined })),
  ),
)

/**
 * Parse a YAML document, or report that there is none to read.
 * @param path - the document.
 * @returns its value, or undefined when it is missing, unreadable, or not YAML.
 */
function readDocument(path: string): unknown {
  try {
    return load(readFileSync(path, 'utf8'), { schema: TOLERANT })
  } catch {
    return undefined
  }
}

/**
 * The preference a theme section holds, if it is one the harness defines.
 * @param section - a `ui-theme` settings section, or whatever stood in its place.
 * @returns the preference, or undefined when the section states none.
 */
function preferenceIn(section: unknown): ThemePreference | undefined {
  if (section === null || typeof section !== 'object' || Array.isArray(section)) return undefined
  const preference = (section as Record<string, unknown>).preference
  return preference === 'light' || preference === 'dark' || preference === 'system' ? preference : undefined
}

/**
 * The theme a profile patch sets.
 *
 * The last `ui-theme` row wins, as it does for the harness, which applies the
 * rows in order.
 * @param patch - the parsed profile patch.
 * @returns the preference, or undefined when no row states one.
 */
function preferenceInPatch(patch: unknown): ThemePreference | undefined {
  if (!Array.isArray(patch)) return undefined
  let found: ThemePreference | undefined
  for (const row of patch as unknown[]) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const { id, config } = row as Record<string, unknown>
    if (id !== THEME_ENTRY) continue
    found = preferenceIn(config) ?? found
  }
  return found
}

/**
 * Read the theme the harness is set to.
 *
 * From the profile patch, where harness 0.3 keeps it; failing that, from the
 * `settings.yaml` an earlier harness keeps it in. `system` when neither says —
 * the same default the harness itself applies, so a surface that cannot read
 * either document lands where the harness would have put it anyway.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @returns the stored preference.
 */
export function harnessTheme(dshHome: string): ThemePreference {
  const fromProfile = preferenceInPatch(readDocument(profilePatchPath(dshHome)))
  if (fromProfile !== undefined) return fromProfile
  const legacy = readDocument(settingsPath(dshHome))
  if (legacy === null || typeof legacy !== 'object' || Array.isArray(legacy)) return 'system'
  return preferenceIn((legacy as Record<string, unknown>)[THEME_ENTRY]) ?? 'system'
}
