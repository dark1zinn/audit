import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core"
import { Slice } from "@tiptap/pm/model"
import { act } from "@testing-library/react"

/** The Tiptap editor behind a rendered `textbox`. */
export const editorOf = (textbox: HTMLElement): Editor => {
  const editor = (textbox as TiptapEditorHTMLElement).editor
  if (editor === undefined) throw new Error("not a Tiptap editor")
  return editor
}

/**
 * Types `text` one character at a time through the editor's text-input handlers, as a keyboard
 * does, so input rules run. `\n` presses Enter.
 */
export const typeInto = (editor: Editor, text: string) =>
  act(() => {
    for (const char of text) {
      if (char === "\n") {
        editor.commands.keyboardShortcut("Enter")
        continue
      }
      const { view } = editor
      const { from, to } = view.state.selection
      const insert = () => view.state.tr.insertText(char, from, to)
      const handled = view.someProp("handleTextInput", (handle) =>
        handle(view, from, to, char, insert),
      )
      if (handled !== true) view.dispatch(insert())
    }
  })

/**
 * Pastes clipboard data into the editor through its paste handlers. Returns whether a handler took
 * it; when none does, the browser's default paste would run.
 */
export const pasteInto = (editor: Editor, data: Readonly<Record<string, string>>): boolean => {
  const event = {
    clipboardData: {
      files: [] as File[],
      getData: (type: string) => data[type] ?? "",
    },
    preventDefault: () => undefined,
  } as unknown as ClipboardEvent
  let handled = false
  act(() => {
    const { view } = editor
    handled = view.someProp("handlePaste", (handle) => handle(view, event, Slice.empty)) === true
  })
  return handled
}

/** Top-level block types of the document, with the text of each. */
export const blocksOf = (editor: Editor) =>
  (editor.getJSON().content ?? []).map((block) => [block.type, textOf(block)])

const textOf = (node: { text?: string; content?: ReadonlyArray<unknown> }): string =>
  node.text ??
  (node.content ?? [])
    .map((child) => textOf(child as { text?: string; content?: ReadonlyArray<unknown> }))
    .join("")
