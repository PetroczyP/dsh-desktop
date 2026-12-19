/**
 * A `token` query value. The alphabet is the launch token's own — base64url —
 * so a match ends where the token does and leaves the rest of the message
 * alone, whatever punctuation follows it.
 */
const TOKEN_QUERY = /([?&]token=)[A-Za-z0-9_-]+/g

/**
 * Take the launch token out of text that may quote the harness URL.
 *
 * Only the value goes: `?token=` stays, so the message still says a token was
 * there, which is what tells a reader the URL was the authenticated one.
 * @param text - a message that may contain a harness URL.
 * @returns the same text with every `token` value replaced.
 */
export function redactLaunchToken(text: string): string {
  return text.replace(TOKEN_QUERY, '$1<redacted>')
}

/** The part of `process` that `keepLaunchTokenOutOfWarnings` replaces. */
export interface WarningEmitter {
  emitWarning(warning: string | Error, ...rest: unknown[]): void
}

/**
 * Keep the launch token out of the warning Electron raises for a failed load.
 *
 * Electron reports a failed navigation as a process warning that quotes the
 * whole URL — `Failed to load URL: http://127.0.0.1:<port>/?token=… with
 * error: ERR_CONNECTION_REFUSED` — and it does so whether or not the `loadURL`
 * promise is handled, so there is no call site to fix it at. The harness URL
 * carries the launch token (see `ServerHandle.url`), so a window that failed to
 * load would print a working credential to stderr, where a terminal's
 * scrollback or a log pasted into an issue keeps it.
 *
 * Electron looks `emitWarning` up on `process` each time it warns, which is
 * why replacing it reaches that warning — and why the guard sits here rather
 * than on a `'warning'` listener: a listener only observes, after the default
 * handler has already been handed the text.
 *
 * Only a string is rewritten, because a string is what Electron passes.
 * Anything else goes through exactly as given, options included. Redacting an
 * Error would mean writing to an object its caller owns, which throws when
 * that object is frozen — and a guard on warnings must never turn one into an
 * exception in whoever raised it. Nothing in this app warns with an Error, or
 * with a `detail`, that quotes the URL.
 * @param target - the process to guard; injectable for tests.
 */
export function keepLaunchTokenOutOfWarnings(target: WarningEmitter = process as WarningEmitter): void {
  const emit = target.emitWarning
  target.emitWarning = (warning, ...rest) => {
    emit.call(target, typeof warning === 'string' ? redactLaunchToken(warning) : warning, ...rest)
  }
}
