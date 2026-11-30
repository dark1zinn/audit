import type { Editor } from "@tiptap/core"
import type { JsonNode } from "@audit/editor/json"

/** A span of the editor's text: positions in that editor, and the text it shows. */
export interface SurfaceSelection {
  readonly from: number
  readonly to: number
  readonly text: string
}

/**
 * What the doc header acts on (Copy as Markdown, AI rewrite and insert), whichever editor shows
 * the doc: live preview or source mode.
 */
export interface TextSurface {
  /** The selection, its text without editor syntax (for AI actions). */
  readonly selection: () => SurfaceSelection
  /** Replaces a range `selection` returned with text, as typed there. */
  readonly replace: (range: { readonly from: number; readonly to: number }, text: string) => void
  /** The whole doc as it reads now, unsaved edits included. */
  readonly doc: () => JsonNode
}

/** The live (ProseMirror) editor as a surface. */
export const editorSurface = (editor: Editor): TextSurface => ({
  selection: () => {
    const { from, to } = editor.state.selection
    return { from, to, text: editor.state.doc.textBetween(from, to, "\n").trim() }
  },
  replace: (range, text) => {
    const size = editor.state.doc.content.size
    editor
      .chain()
      .focus()
      .insertContentAt({ from: Math.min(range.from, size), to: Math.min(range.to, size) }, text)
      .run()
  },
  doc: () => editor.getJSON() as JsonNode,
})
