import { describe, expect, it, vi } from 'vitest'
import { keepLaunchTokenOutOfWarnings, redactLaunchToken, type WarningEmitter } from './launch-token'

describe('redactLaunchToken', () => {
  it('replaces the token in the warning Electron prints for a failed load', () => {
    expect(
      redactLaunchToken('Failed to load URL: http://127.0.0.1:61236/?token=aB3-_xYz with error: ERR_CONNECTION_REFUSED'),
    ).toBe('Failed to load URL: http://127.0.0.1:61236/?token=<redacted> with error: ERR_CONNECTION_REFUSED')
  })

  it('stops at the quote a message wraps the URL in', () => {
    expect(redactLaunchToken("ERR_FAILED (-2) loading 'http://127.0.0.1:1/?token=aB3-_xYz'")).toBe(
      "ERR_FAILED (-2) loading 'http://127.0.0.1:1/?token=<redacted>'",
    )
  })

  it('keeps the parameters and the fragment around the token', () => {
    expect(redactLaunchToken('http://127.0.0.1:1/?a=1&token=aB3-_xYz&b=2#top')).toBe(
      'http://127.0.0.1:1/?a=1&token=<redacted>&b=2#top',
    )
  })

  it('replaces every token in the text, not only the first', () => {
    expect(redactLaunchToken('http://127.0.0.1:1/?token=one (LAN: http://192.168.1.5:1/?token=two)')).toBe(
      'http://127.0.0.1:1/?token=<redacted> (LAN: http://192.168.1.5:1/?token=<redacted>)',
    )
  })

  it('ends where the token does, leaving the diagnostics that follow it', () => {
    expect(redactLaunchToken('unexpected ?token=aB3-_xYz,reason=missing;field=123')).toBe(
      'unexpected ?token=<redacted>,reason=missing;field=123',
    )
  })

  it('leaves text without a token query as it was', () => {
    const text = 'Failed to load URL: http://127.0.0.1:61236/ with error: ERR_CONNECTION_REFUSED'
    expect(redactLaunchToken(text)).toBe(text)
  })
})

describe('keepLaunchTokenOutOfWarnings', () => {
  function guarded(): { target: WarningEmitter; emitted: ReturnType<typeof vi.fn> } {
    const emitted = vi.fn()
    const target: WarningEmitter = { emitWarning: emitted }
    keepLaunchTokenOutOfWarnings(target)
    return { target, emitted }
  }

  it('redacts a string warning and passes the type and code through untouched', () => {
    const { target, emitted } = guarded()
    target.emitWarning('Failed to load URL: http://127.0.0.1:1/?token=aB3-_xYz with error: ERR_FAILED', 'electron', 'E1')
    expect(emitted).toHaveBeenCalledWith(
      'Failed to load URL: http://127.0.0.1:1/?token=<redacted> with error: ERR_FAILED',
      'electron',
      'E1',
    )
  })

  it('calls the original with the process as its receiver', () => {
    const receivers: unknown[] = []
    const target: WarningEmitter = {
      emitWarning(this: unknown) {
        receivers.push(this)
      },
    }
    keepLaunchTokenOutOfWarnings(target)
    target.emitWarning('nothing secret here')
    expect(receivers).toEqual([target])
  })

  it('leaves a warning with no token in it exactly as it was', () => {
    const { target, emitted } = guarded()
    const options = { type: 'DeprecationWarning' }
    target.emitWarning('Something else went wrong', options)
    expect(emitted).toHaveBeenCalledWith('Something else went wrong', options)
    expect(emitted.mock.calls[0][1]).toBe(options)
  })

  it('hands a frozen Error through as it is, rather than throwing on a write to it', () => {
    const { target, emitted } = guarded()
    const warning = Object.freeze(new Error("ERR_FAILED (-2) loading 'http://127.0.0.1:1/?token=aB3-_xYz'"))
    expect(() => target.emitWarning(warning)).not.toThrow()
    expect(emitted.mock.calls[0][0]).toBe(warning)
    expect(warning.message).toContain('aB3-_xYz')
  })

  it('hands on what is neither a string nor an Error, so the original can refuse it itself', () => {
    const { target, emitted } = guarded()
    expect(() => target.emitWarning(42 as unknown as string)).not.toThrow()
    expect(emitted).toHaveBeenCalledWith(42)
  })
})
