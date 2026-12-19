/** One row of the harness's session list, as far as this reads it. */
export interface SessionRow {
  cwd?: string
  /**
   * Which parts of the page are holding this session open, by name, and how
   * many times each. Present since harness 0.3; a name with no holders is
   * absent rather than zero.
   */
  retainedBy?: Readonly<Record<string, number | undefined>>
}

/**
 * The part of the harness's session list this reads.
 *
 * The list has said which session is open in two ways. Up to harness 0.2 it
 * carried the answer itself, as `current`. Since 0.3 the list is a catalog
 * only, and the open session is the one the page's main view is holding: its
 * row lists `mainView` under `retainedBy`. Both are read, so one plugin build
 * serves either harness.
 */
export interface SessionList {
  current?: string | undefined
  byId: Record<string, SessionRow>
}

/** An observable the harness's client runtime exposes. */
export interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/**
 * The name the harness's conversation view holds its session under.
 *
 * It is the harness's own name for that view, not one chosen here. Should the
 * harness rename it, `currentCwd` finds no open session and the tree stops
 * following — which the packaged smoke test is there to catch.
 */
const MAIN_VIEW = 'mainView'

/**
 * The working directory of the session the user is looking at.
 * @param list - the harness's session list snapshot.
 * @returns its `cwd`, or undefined when nothing is open or it has none.
 */
export function currentCwd(list: SessionList): string | undefined {
  if (list.current !== undefined) return list.byId[list.current]?.cwd
  for (const row of Object.values(list.byId)) {
    if ((row.retainedBy?.[MAIN_VIEW] ?? 0) > 0) return row.cwd
  }
  return undefined
}

/**
 * Report the session's working directory whenever it changes.
 *
 * The harness knows which session is open; this reports it rather than
 * leaving the desktop app to infer it from files on disk, which only move
 * when a session is created or writes something — not when the user simply
 * switches to one.
 *
 * Only on change, and only when there is one: the list fires for every
 * message, title, and token that lands, and re-sending the same directory
 * would redraw a file tree under the user for no reason.
 * @param sessions - the harness's session list observable.
 * @param report - called with each new working directory.
 * @returns a function that stops reporting.
 */
export function followCurrentWorkspace(
  sessions: Observable<SessionList>,
  report: (cwd: string) => void,
): () => void {
  let last: string | undefined
  const check = (): void => {
    const cwd = currentCwd(sessions.getSnapshot())
    if (cwd === undefined || cwd === last) return
    last = cwd
    report(cwd)
  }
  check()
  return sessions.subscribe(check)
}
