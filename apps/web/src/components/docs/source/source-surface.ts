import type { EditorView } from "@codemirror/view"
import type * as Y from "yjs"
import { fromSource } from "@audit/editor/source"
import { jsonToText } from "@audit/editor/text"
import { ydocToJson } from "@audit/editor/ydoc"
import type { TextSurface } from "../text-surface.ts"

/** Text a source-mode range reads as, without Markdown syntax or hidden ids. */
const plainText = (markdown: string): string => {
  try {
    return jsonToText(fromSource(markdown).toJSON()).trim()
  } catch {
    return markdown.trim()
  }
}

/**
 * Source mode as a surface: selections are CodeMirror ranges, inserts are typed into the
 * Markdown (and saved like any edit), and the doc is the text as it reads now, falling back to the
 * shared doc while the text is one the server would refuse.
 */
export const sourceSurface = (view: EditorView, ydoc: Y.Doc): TextSurface => ({
  selection: () => {
    const { from, to } = view.state.selection.main
    return { from, to, text: plainText(view.state.sliceDoc(from, to)) }
  },
  replace: (range, text) => {
    const length = view.state.doc.length
    const from = Math.min(range.from, length)
    const to = Math.min(range.to, length)
    view.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      userEvent: "input.paste",
    })
    view.focus()
  },
  doc: () => {
    try {
      return fromSource(view.state.doc.toString()).toJSON()
    } catch {
      return ydocToJson(ydoc)
    }
  },
})
