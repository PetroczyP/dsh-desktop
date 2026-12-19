/**
 * The harness's message box.
 *
 * It has been two different things. Up to harness 0.2 it was a plain
 * `<textarea>`; since then it is a rich-text editor — a `contenteditable`
 * element the harness marks `data-composer-input` — because the box now holds
 * file and session references as well as text. Both are supported, so the same
 * plugin build serves whichever harness the app is pointed at.
 */
export type Composer =
  | { kind: 'field'; element: HTMLTextAreaElement | HTMLInputElement }
  | { kind: 'editor'; element: HTMLElement }

/**
 * Whether an element is laid out on the page.
 *
 * `offsetParent` is null for anything inside a `display: none` subtree — a
 * settings page behind the conversation, a collapsed panel — which is exactly
 * what must not be mistaken for the box the user is typing in.
 * @param element - the candidate.
 * @returns true when it is displayed.
 */
function isShown(element: HTMLElement): boolean {
  return element.offsetParent !== null
}

/**
 * The message box on the page, if there is one.
 *
 * The harness's own marker comes first: it names the composer outright, where
 * anything else is a guess. Failing that, the page's last visible multi-line
 * text box — found by role rather than by class, since the harness's class
 * names are generated and change between builds.
 * @returns the box, or undefined when no conversation is showing.
 */
export function findComposer(): Composer | undefined {
  const marked = [...document.querySelectorAll<HTMLElement>('[data-composer-input]')].filter(
    (element) => element.isContentEditable && isShown(element),
  )
  const editor = marked[marked.length - 1]
  if (editor !== undefined) return { kind: 'editor', element: editor }

  const fields = [...document.querySelectorAll('textarea')].filter(
    (box) => !box.disabled && !box.readOnly && isShown(box),
  )
  const field = fields[fields.length - 1]
  if (field !== undefined) return { kind: 'field', element: field }

  const editables = [...document.querySelectorAll<HTMLElement>('[role="textbox"][aria-multiline="true"]')].filter(
    (element) => element.isContentEditable && isShown(element),
  )
  const editable = editables[editables.length - 1]
  return editable === undefined ? undefined : { kind: 'editor', element: editable }
}

/**
 * What to add: the text, a space after it so typing can carry on, and a space
 * before it unless the box is empty or already ends in one.
 * @param current - what the box holds now.
 * @param text - what is being added.
 * @returns the characters to insert at the end.
 */
function addition(current: string, text: string): string {
  const separator = current === '' || /\s$/.test(current) ? '' : ' '
  return `${separator}${text} `
}

/**
 * Write into a plain field.
 *
 * The field is React-controlled, so assigning `value` is not enough: React
 * holds its own copy and would overwrite it on the next render. Writing
 * through the prototype's setter and then dispatching `input` is what makes
 * React see the change as one the user made.
 * @param field - the field.
 * @param text - what to append.
 * @returns whether the field could be written.
 */
function appendToField(field: HTMLTextAreaElement | HTMLInputElement, text: string): boolean {
  const setter = Object.getOwnPropertyDescriptor(
    field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value',
  )?.set
  if (setter === undefined) return false
  setter.call(field, `${field.value}${addition(field.value, text)}`)
  field.dispatchEvent(new Event('input', { bubbles: true }))
  field.focus()
  return true
}

/**
 * Write into the rich-text editor.
 *
 * The editor keeps its own document and redraws the element from it, so text
 * put into the DOM directly is gone at the next redraw — and never reaches the
 * draft that is sent. What it does act on is input arriving the way typing
 * does: a `beforeinput` event of type `insertText`, which it turns into an
 * edit of its own document, undoable like any other. `execCommand` is how a
 * page asks the browser to deliver exactly that at the caret; where it is
 * missing or refuses, the same event is dispatched by hand.
 *
 * The caret is moved to the end first. Add to Chat is chosen in another pane,
 * so wherever the caret was left is not where the user is looking.
 * @param editor - the editor's editable element.
 * @param text - what to append.
 * @returns whether the editor took the text.
 */
function appendToEditor(editor: HTMLElement, text: string): boolean {
  const insert = addition(editor.textContent ?? '', text)
  editor.focus()
  const range = document.createRange()
  range.selectNodeContents(editor)
  range.collapse(false)
  const selection = document.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)

  if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, insert)) return true
  // An editor that acts on the event cancels it, having made the edit itself;
  // `dispatchEvent` returns false for a cancelled event.
  return !editor.dispatchEvent(
    new InputEvent('beforeinput', { inputType: 'insertText', data: insert, bubbles: true, cancelable: true }),
  )
}

/**
 * Put a path into the harness's message box, after whatever is already there.
 * @param text - what to append.
 * @param composer - the box to write into; defaults to the page's own.
 * @returns whether the text went in. False when no conversation is showing,
 *   or the box would not take it.
 */
export function appendToComposer(text: string, composer = findComposer()): boolean {
  if (composer === undefined) return false
  return composer.kind === 'field' ? appendToField(composer.element, text) : appendToEditor(composer.element, text)
}
