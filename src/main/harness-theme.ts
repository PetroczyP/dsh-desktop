import { join } from 'node:path'
import { profilePatchPath, profileRows, readYaml } from './harness-profile'
import { PROFILE } from './harness-source'

// Where the theme lives is the profile's business; see `harness-profile.ts`.
export { profilePatchPath }

/** What the harness's Appearance row stores. */
export type ThemePreference = 'light' | 'dark' | 'system'

/** The id of the harness entry that owns the theme, and the name of its settings section. */
const THEME_ENTRY = 'ui-theme'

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
  // The last `ui-theme` row that states a preference wins, as it does for the
  // harness, which applies the rows in order.
  let fromProfile: ThemePreference | undefined
  for (const row of profileRows(dshHome)) {
    if (row.id === THEME_ENTRY) fromProfile = preferenceIn(row.config) ?? fromProfile
  }
  if (fromProfile !== undefined) return fromProfile
  const legacy = readYaml(settingsPath(dshHome))
  if (legacy === null || typeof legacy !== 'object' || Array.isArray(legacy)) return 'system'
  return preferenceIn((legacy as Record<string, unknown>)[THEME_ENTRY]) ?? 'system'
}
