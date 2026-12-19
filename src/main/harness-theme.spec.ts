import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { harnessTheme, profilePatchPath, settingsPath, themeDocuments } from './harness-theme'

/**
 * A `$DSH_HOME` holding the given documents, or neither.
 * @param documents - the profile patch (harness 0.3) and the settings document (0.2 and earlier).
 * @returns the home directory.
 */
function home(documents: { profile?: string; settings?: string } = {}): string {
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-theme-'))
  if (documents.profile !== undefined) {
    mkdirSync(dirname(profilePatchPath(dshHome)), { recursive: true })
    writeFileSync(profilePatchPath(dshHome), documents.profile)
  }
  if (documents.settings !== undefined) writeFileSync(settingsPath(dshHome), documents.settings)
  return dshHome
}

/**
 * The row harness 0.3 writes for the theme, exactly as it writes it.
 * @param preference - what the Appearance row was set to.
 * @returns the profile patch text.
 */
function themeRow(preference: string): string {
  return `- id: ui-theme\n  name: "@deepseek-ai/dsh-client-ui-theme"\n  config:\n    preference: ${preference}\n`
}

const OTHER_ROWS =
  '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      ollama:\n        api: openai-completions\n' +
  '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: ollama\n'

describe('harnessTheme, from the harness profile', () => {
  it.each(['dark', 'light', 'system'])('reads %s from the theme row', (preference) => {
    expect(harnessTheme(home({ profile: themeRow(preference) }))).toBe(preference)
  })

  it('finds the row among every other setting the profile holds', () => {
    expect(harnessTheme(home({ profile: `# Your patch layer for this dsh profile\n${OTHER_ROWS}${themeRow('dark')}` }))).toBe('dark')
  })

  it('takes the last theme row, as the harness does when it applies them in order', () => {
    expect(harnessTheme(home({ profile: `${themeRow('dark')}${themeRow('light')}` }))).toBe('light')
  })

  // reason: the profile is the user's to edit and may hold `!!js` rows only
  // the harness evaluates. A parser that refuses the whole document over one
  // would lose the theme row sitting beside it.
  it('still reads the row when the profile carries an expression this app cannot evaluate', () => {
    const profile = `- id: webserver\n  config:\n    port: !!js "3000 + 1"\n    hook: !custom { a: 1 }\n${themeRow('dark')}`
    expect(harnessTheme(home({ profile }))).toBe('dark')
  })

  it('prefers the profile over a settings document left beside it', () => {
    expect(harnessTheme(home({ profile: themeRow('light'), settings: 'ui-theme:\n  preference: dark\n' }))).toBe('light')
  })

  // reason: `system` is what the harness itself shows in each of these.
  it.each([
    ['no theme row', OTHER_ROWS],
    ['a theme row with no config', '- id: ui-theme\n  name: "@deepseek-ai/dsh-client-ui-theme"\n'],
    ['a theme row whose config is not a map', '- id: ui-theme\n  config: dark\n'],
    ['a preference the harness does not define', themeRow('solarized')],
    ['a profile that is a map, not a list of rows', 'ui-theme:\n  preference: dark\n'],
    ['a row that is not a map', '- ui-theme\n'],
    ['an empty profile', '# nothing set yet\n[]\n'],
    ['text that is not YAML', ': : :'],
  ])('falls back to system for %s', (_case, profile) => {
    expect(harnessTheme(home({ profile }))).toBe('system')
  })
})

// Harness 0.2 and earlier kept settings in one `settings.yaml`. 0.3 imports
// it into the profile and renames it away, so it is read only when no profile
// row answers — which is exactly when an older harness is the one running.
describe('harnessTheme, from an older harness’s settings document', () => {
  it.each([
    ['dark', 'ui-theme:\n  preference: dark\n'],
    ['light', 'ui-theme:\n  preference: light\n'],
    ['system', 'ui-theme:\n  preference: system\n'],
  ])('reads %s when the profile says nothing', (expected, settings) => {
    expect(harnessTheme(home({ settings }))).toBe(expected)
  })

  it('reads it when the profile exists but has no theme row', () => {
    expect(harnessTheme(home({ profile: OTHER_ROWS, settings: 'ui-theme:\n  preference: dark\n' }))).toBe('dark')
  })

  it('reads it from a document holding every other section too', () => {
    const settings = 'ui-onboarding:\n  welcomeNoticeVersion: 1\nui-theme:\n  preference: dark\nagent-default-model:\n  provider: openai\n'
    expect(harnessTheme(home({ settings }))).toBe('dark')
  })

  it.each([
    ['no document at all', undefined],
    ['text that is not YAML', ': : :'],
    ['a document that is a list', '- one\n- two\n'],
    ['no ui-theme section', 'ui-onboarding:\n  welcomeNoticeVersion: 1\n'],
    ['a ui-theme section that is not a map', 'ui-theme: dark\n'],
    ['a preference the harness does not define', 'ui-theme:\n  preference: solarized\n'],
    ['no preference field', 'ui-theme:\n  other: 1\n'],
  ])('falls back to system for %s', (_case, settings) => {
    expect(harnessTheme(home({ settings }))).toBe('system')
  })
})

describe('themeDocuments', () => {
  it('names both places the theme can live, each as the directory to watch and the file to watch for', () => {
    const dshHome = home()
    const documents = themeDocuments(dshHome)
    expect(documents.map(({ directory, file }) => join(directory, file))).toEqual([
      profilePatchPath(dshHome),
      settingsPath(dshHome),
    ])
    expect(documents.map(({ file }) => file)).toEqual([basename(profilePatchPath(dshHome)), 'settings.yaml'])
  })
})
