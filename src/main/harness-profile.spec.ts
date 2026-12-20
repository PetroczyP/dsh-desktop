import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { configRows, profilePatchPath, profileRows, readYaml } from './harness-profile'

/** A `$DSH_HOME` whose profile patch holds the given text, or no profile at all. */
function home(patch?: string): string {
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-profile-'))
  if (patch !== undefined) {
    mkdirSync(dirname(profilePatchPath(dshHome)), { recursive: true })
    writeFileSync(profilePatchPath(dshHome), patch)
  }
  return dshHome
}

describe('profilePatchPath', () => {
  it('is the patch layer of the profile this app boots the harness with', () => {
    expect(profilePatchPath('/home/me/.dsh')).toBe('/home/me/.dsh/profiles/web/cordis.patch.yml')
  })
})

describe('profileRows', () => {
  it('reads each setting the harness wrote, in the order it wrote them', () => {
    const patch =
      '# Your patch layer for this dsh profile\n' +
      '- id: ui-theme\n  name: "@deepseek-ai/dsh-client-ui-theme"\n  config:\n    preference: dark\n' +
      '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: claude-local\n    model: qwen4-35b-a3b\n'
    expect(profileRows(home(patch))).toEqual([
      { id: 'ui-theme', config: { preference: 'dark' } },
      { id: 'agent-default-model', config: { provider: 'claude-local', model: 'qwen4-35b-a3b' } },
    ])
  })

  // reason: the profile is the user's to edit and may hold `!!js` rows only
  // the harness evaluates. A parser that refuses the whole document over one
  // would cost this app every setting in it.
  it('reads the rows beside an expression it cannot evaluate', () => {
    const patch =
      '- id: webserver\n  config:\n    port: !!js "3000 + 1"\n    hook: !custom { a: 1 }\n' +
      '- id: ui-theme\n  config:\n    preference: light\n'
    const rows = profileRows(home(patch))
    expect(rows.map((row) => row.id)).toEqual(['webserver', 'ui-theme'])
    expect(rows[1].config).toEqual({ preference: 'light' })
  })

  it.each([
    ['no profile at all', undefined],
    ['an empty profile', '# nothing set yet\n[]\n'],
    ['a profile that is a map, not a list of rows', 'ui-theme:\n  preference: dark\n'],
    ['text that is not YAML', ': : :'],
  ])('has no rows for %s', (_case, patch) => {
    expect(profileRows(home(patch))).toEqual([])
  })
})

describe('configRows', () => {
  it('leaves out everything that sets nothing on a named entry', () => {
    const patch = [
      { id: 'kept', config: { a: 1 } },
      { insert: [{ id: 'desktop-pane', name: '@onetest/dsh-desktop-pane' }] },
      { id: 'no-config' },
      { id: 'config-is-a-list', config: [1, 2] },
      { id: 'config-is-text', config: 'dark' },
      { id: 42, config: { a: 1 } },
      'a bare string',
      null,
    ]
    expect(configRows(patch)).toEqual([{ id: 'kept', config: { a: 1 } }])
  })
})

describe('readYaml', () => {
  it('answers a missing file with nothing, rather than throwing', () => {
    expect(readYaml(join(home(), 'absent.yml'))).toBeUndefined()
  })
})
