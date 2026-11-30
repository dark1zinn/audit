import { Extension } from "@tiptap/core"
import { t } from "@lingui/core/macro"
import type { Node as PmNode } from "@tiptap/pm/model"
import { Plugin, PluginKey, Selection, TextSelection, type EditorState } from "@tiptap/pm/state"
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view"
import { isDark, renderDiagram } from "./mermaid.tsx"

/** Plugin state: whether the editor has focus. */
const key = new PluginKey<boolean>("mermaidPreview")

const isDiagram = (node: PmNode) =>
  node.type.name === "codeBlock" && node.attrs["language"] === "mermaid"

/** Whether the caret (or the whole selection) is inside the block at `pos`. */
const holdsSelection = (state: EditorState, pos: number, node: PmNode) =>
  state.selection.from > pos && state.selection.to < pos + node.nodeSize

/** Puts the caret at the start of the block's source, or just after the block. */
const moveCaret = (view: EditorView, getPos: () => number | undefined, into: boolean) => {
  const pos = getPos()
  if (pos === undefined) return
  // The widget sits right after its block: the block ends at `pos`.
  const block = view.state.doc.resolve(pos).nodeBefore
  if (block === null) return
  const start = pos - block.nodeSize
  const { tr } = view.state
  tr.setSelection(
    into ? TextSelection.create(tr.doc, start + 1) : Selection.near(tr.doc.resolve(pos)),
  )
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

/**
 * The diagram (or, while editing its source, only the toggle) shown right after a Mermaid block,
 * at `at`, the block's end.
 */
const preview = (at: number, source: string, editing: boolean, editable: boolean) =>
  Decoration.widget(
    at,
    (view, getPos) => {
      const root = document.createElement("div")
      root.className = "mermaid-preview"
      root.contentEditable = "false"
      if (editable) {
        const toggle = document.createElement("button")
        toggle.type = "button"
        toggle.className = "mermaid-toggle"
        toggle.textContent = editing ? t`Show diagram` : t`Edit diagram source`
        toggle.addEventListener("mousedown", (event) => event.preventDefault())
        toggle.addEventListener("click", () => moveCaret(view, getPos, !editing))
        root.append(toggle)
      }
      if (editing) return root
      const diagram = document.createElement("div")
      diagram.className = "mermaid-diagram"
      root.append(diagram)
      if (editable) diagram.addEventListener("click", () => moveCaret(view, getPos, true))
      void renderDiagram(source, isDark()).then((result) => {
        if ("svg" in result) {
          // Mermaid "strict" output, sanitised by `renderDiagram`; the SVG carries its own roles.
          diagram.innerHTML = result.svg
          return
        }
        diagram.dataset["mermaidError"] = ""
        diagram.textContent = t`This diagram could not be drawn: ${result.error}`
      })
      return root
    },
    {
      side: 1,
      // Same source and mode: ProseMirror keeps the drawn diagram instead of drawing it again.
      key: `mermaid:${editing ? "edit" : "view"}:${editable ? "rw" : "ro"}:${source}`,
      ignoreSelection: true,
      stopEvent: () => true,
    },
  )

/** `editing`: the editor is editable and focused, so the block holding the caret shows source. */
const decorate = (state: EditorState, editing: boolean, editable: boolean): DecorationSet => {
  const decorations: Decoration[] = []
  state.doc.descendants((node, pos) => {
    if (!isDiagram(node)) return !node.isTextblock
    const source = node.textContent
    if (source.trim() === "") return false
    const open = editing && holdsSelection(state, pos, node)
    const end = pos + node.nodeSize
    if (!open) decorations.push(Decoration.node(pos, end, { class: "mermaid-source-hidden" }))
    decorations.push(preview(end, source, open, editable))
    return false
  })
  return DecorationSet.create(state.doc, decorations)
}

/**
 * Mermaid code blocks show their diagram: the source is hidden until the caret enters the block
 * (click the diagram or its "Edit diagram source", or move into it), and comes back as a diagram
 * when the caret or the focus leaves ("Show diagram"). A document opening with its caret in a
 * diagram still shows the diagram. Read-only editors show only the diagram. Not used in chat.
 */
export const MermaidPreview = Extension.create({
  name: "mermaidPreview",
  addProseMirrorPlugins() {
    const { editor } = this
    const focusChanged = (view: EditorView, focused: boolean) => {
      if (key.getState(view.state) !== focused) view.dispatch(view.state.tr.setMeta(key, focused))
      return false
    }
    return [
      new Plugin<boolean>({
        key,
        state: {
          init: () => false,
          apply: (tr, focused) => (tr.getMeta(key) as boolean | undefined) ?? focused,
        },
        props: {
          decorations(state) {
            const focused = key.getState(state) === true
            return decorate(state, focused && editor.isEditable, editor.isEditable)
          },
          handleDOMEvents: {
            focus: (view) => focusChanged(view, true),
            blur: (view) => focusChanged(view, false),
          },
        },
      }),
    ]
  },
})
