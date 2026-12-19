// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendToComposer, findComposer, type Composer } from './composer.ts'

/**
 * Make an element count as laid out.
 *
 * jsdom has no layout, so `offsetParent` is always null there — which is the
 * very thing the code reads to tell a displayed box from a hidden one.
 * @param element - the element to show or hide.
 * @param shown - whether it is displayed.
 */
function show(element: HTMLElement, shown = true): void {
  Object.defineProperty(element, 'offsetParent', { configurable: true, get: () => (shown ? document.body : null) })
}

/** A textarea standing in for the message box of harness 0.2 and earlier. */
function field(value = ''): Composer & { kind: 'field'; element: HTMLTextAreaElement } {
  const box = document.createElement('textarea')
  box.value = value
  document.body.append(box)
  show(box)
  return { kind: 'field', element: box }
}

/** A contenteditable standing in for the rich-text message box of harness 0.3. */
function editor(text = '', marked = true): Composer & { kind: 'editor' } {
  const box = document.createElement('div')
  box.setAttribute('contenteditable', 'true')
  box.setAttribute('role', 'textbox')
  box.setAttribute('aria-multiline', 'true')
  if (marked) box.dataset.composerInput = 'true'
  box.textContent = text
  // jsdom does not compute `isContentEditable` from the attribute.
  Object.defineProperty(box, 'isContentEditable', { configurable: true, get: () => true })
  document.body.append(box)
  show(box)
  return { kind: 'editor', element: box }
}

/**
 * Stand in for the browser's `insertText` command: put the text where the
 * selection is, the way an editor acting on the resulting input would.
 * @returns the mock, so a test can read what it was asked to insert.
 */
function browserInsertsText(): ReturnType<typeof vi.fn> {
  const command = vi.fn((name: string, _ui: boolean, value: string) => {
    if (name !== 'insertText') return false
    const range = document.getSelection()?.getRangeAt(0)
    if (range === undefined) return false
    range.insertNode(document.createTextNode(value))
    return true
  })
  document.execCommand = command as unknown as typeof document.execCommand
  return command
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  Reflect.deleteProperty(document, 'execCommand')
})

describe('appendToComposer, into a plain field', () => {
  it('appends the path to what is already typed', () => {
    const box = field('look at')
    expect(appendToComposer('/p/demo/notes.md', box)).toBe(true)
    expect(box.element.value).toBe('look at /p/demo/notes.md ')
  })

  it('adds no leading space to an empty box', () => {
    const box = field()
    appendToComposer('/p/demo/notes.md', box)
    expect(box.element.value).toBe('/p/demo/notes.md ')
  })

  it('does not double the space when one is already there', () => {
    const box = field('look at ')
    appendToComposer('/p/demo/notes.md', box)
    expect(box.element.value).toBe('look at /p/demo/notes.md ')
  })

  // reason: the box is React-controlled. Assigning `value` leaves React's own
  // copy stale, and the next render puts the old text back — so the change
  // has to arrive as an input event.
  it('dispatches an input event that bubbles', () => {
    const box = field()
    const seen = vi.fn()
    document.body.addEventListener('input', seen)
    appendToComposer('/p/demo/notes.md', box)
    expect(seen).toHaveBeenCalled()
  })

  it('focuses the box, so what was added can be typed after', () => {
    const box = field()
    appendToComposer('/p/demo/notes.md', box)
    expect(document.activeElement).toBe(box.element)
  })
})

describe('appendToComposer, into the rich-text editor', () => {
  // reason: the editor redraws its element from its own document, so text set
  // on the DOM never reaches the draft. It has to arrive as typed input.
  it('asks the browser to insert the text as typing, rather than setting it on the element', () => {
    const command = browserInsertsText()
    const box = editor()
    expect(appendToComposer('/p/demo/notes.md', box)).toBe(true)
    expect(command).toHaveBeenCalledWith('insertText', false, '/p/demo/notes.md ')
    expect(box.element.textContent).toBe('/p/demo/notes.md ')
  })

  it('puts a space before the path when there is text already', () => {
    browserInsertsText()
    const box = editor('look at')
    appendToComposer('/p/demo/notes.md', box)
    expect(box.element.textContent).toBe('look at /p/demo/notes.md ')
  })

  it('does not double a space the text already ends in, a non-breaking one included', () => {
    const command = browserInsertsText()
    appendToComposer('/p/demo/notes.md', editor('look at\u00a0'))
    expect(command).toHaveBeenCalledWith('insertText', false, '/p/demo/notes.md ')
  })

  // reason: Add to Chat is chosen in another pane, so the caret is wherever it
  // was last left — and inserting there would split what the user had typed.
  it('inserts at the end, wherever the caret was left', () => {
    browserInsertsText()
    const box = editor('look at')
    const text = box.element.firstChild as Text
    document.getSelection()?.setBaseAndExtent(text, 2, text, 2)
    appendToComposer('/p/demo/notes.md', box)
    expect(box.element.textContent).toBe('look at /p/demo/notes.md ')
  })

  it('focuses the editor, so what was added can be typed after', () => {
    browserInsertsText()
    const box = editor()
    box.element.tabIndex = 0
    appendToComposer('/p/demo/notes.md', box)
    expect(document.activeElement).toBe(box.element)
  })

  it('dispatches the typed-input event itself when the browser has no such command', () => {
    const box = editor('look at')
    const seen: InputEvent[] = []
    box.element.addEventListener('beforeinput', (event) => {
      seen.push(event as InputEvent)
      // What an editor does once it has made the edit in its own document.
      event.preventDefault()
    })
    expect(appendToComposer('/p/demo/notes.md', box)).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0].inputType).toBe('insertText')
    expect(seen[0].data).toBe(' /p/demo/notes.md ')
  })

  it('falls back to that event when the command refuses', () => {
    document.execCommand = vi.fn(() => false) as unknown as typeof document.execCommand
    const box = editor()
    box.element.addEventListener('beforeinput', (event) => event.preventDefault())
    expect(appendToComposer('/p/demo/notes.md', box)).toBe(true)
  })

  it('reports failure when nothing acts on the input, instead of claiming the path went in', () => {
    expect(appendToComposer('/p/demo/notes.md', editor())).toBe(false)
  })
})

describe('findComposer', () => {
  it('finds the editor the harness marks as its composer', () => {
    const box = editor()
    expect(findComposer()).toEqual({ kind: 'editor', element: box.element })
  })

  // reason: a page can hold other text boxes — a rename field, a settings
  // form. The harness's own marker is the one thing that names the composer.
  it('prefers the marked editor over a textarea elsewhere on the page', () => {
    const box = editor()
    field()
    expect(findComposer()?.element).toBe(box.element)
  })

  it('finds a textarea when there is no editor, as in harness 0.2', () => {
    const box = field()
    expect(findComposer()).toEqual({ kind: 'field', element: box.element })
  })

  it('takes the last one when a page shows several, which is the one below the conversation', () => {
    field()
    const last = field()
    expect(findComposer()?.element).toBe(last.element)
  })

  it('passes over a box that is not displayed', () => {
    const hidden = editor()
    show(hidden.element, false)
    const shown = field()
    expect(findComposer()?.element).toBe(shown.element)
  })

  it('passes over a textarea that cannot be typed in', () => {
    const locked = field()
    locked.element.readOnly = true
    expect(findComposer()).toBeUndefined()
  })

  it('falls back to an unmarked multi-line text box when nothing else is there', () => {
    const box = editor('', false)
    expect(findComposer()).toEqual({ kind: 'editor', element: box.element })
  })

  it('reports nothing when no conversation is showing', () => {
    expect(findComposer()).toBeUndefined()
    expect(appendToComposer('/p/demo/notes.md')).toBe(false)
  })
})
