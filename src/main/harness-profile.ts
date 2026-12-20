import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_SCHEMA, load, Type } from 'js-yaml'
import { PROFILE } from './harness-source'

/**
 * The harness profile's patch layer, where the harness keeps its settings.
 *
 * Since harness 0.3 every settings section is a row of this document: a
 * top-level list of `{ id, name, config }` entries — the theme under
 * `ui-theme`, the model providers under `llm-pi-ai`, the default model under
 * `agent-default-model`. The profile is the one this app boots the harness
 * with, so it is the one whose settings the user is looking at.
 *
 * Read, never written: every one of these belongs to a control in the
 * harness's own Settings, and this app follows what is set there rather than
 * keeping a second copy that can disagree.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @returns the absolute `cordis.patch.yml` path of this app's profile.
 */
export function profilePatchPath(dshHome: string): string {
  return join(dshHome, 'profiles', PROFILE, 'cordis.patch.yml')
}

/**
 * A YAML schema that reads past tags it does not know.
 *
 * The profile patch is the user's to edit and may carry `!!js` expressions,
 * which only the harness's own loader evaluates. js-yaml refuses a document
 * with an unknown tag outright, and one such row anywhere in the file would
 * cost this app every row beside it. A tagged value is read as nothing,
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
export function readYaml(path: string): unknown {
  try {
    return load(readFileSync(path, 'utf8'), { schema: TOLERANT })
  } catch {
    return undefined
  }
}

/** One row of a profile patch that names the entry it configures. */
export interface ProfileRow {
  id: string
  config: Record<string, unknown>
}

/**
 * The rows of a parsed profile patch that set something on a named entry.
 *
 * Anything else a patch may hold — an insert list, a disable, a row with no
 * config, a document that is not a list at all — configures nothing this app
 * reads, and is left out rather than failing the read.
 * @param patch - a parsed profile patch, or whatever stood in its place.
 * @returns the id-targeted rows that carry a config map, in document order.
 */
export function configRows(patch: unknown): ProfileRow[] {
  if (!Array.isArray(patch)) return []
  const rows: ProfileRow[] = []
  for (const row of patch as unknown[]) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const { id, config } = row as Record<string, unknown>
    if (typeof id !== 'string') continue
    if (config === null || typeof config !== 'object' || Array.isArray(config)) continue
    rows.push({ id, config: config as Record<string, unknown> })
  }
  return rows
}

/**
 * The settings rows of this app's harness profile.
 * @param dshHome - the resolved `$DSH_HOME` directory.
 * @returns the profile's id-targeted config rows; empty when there is no profile to read.
 */
export function profileRows(dshHome: string): ProfileRow[] {
  return configRows(readYaml(profilePatchPath(dshHome)))
}
