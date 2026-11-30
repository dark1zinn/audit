import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react"
import { InputRule, type Editor } from "@tiptap/core"
import type { Node as PmNode, NodeType } from "@tiptap/pm/model"
import { NodeSelection, Selection, type Transaction } from "@tiptap/pm/state"
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react"
import { useLingui } from "@lingui/react/macro"
import { MathBlock, MathInline } from "@audit/editor/extensions"
import { MathTex } from "./math.tsx"

/** Asks a formula's node view to open its source; sent by Enter on a selected formula. */
const EDIT_EVENT = "audit:math-edit"

/**
 * `$x^2$` typed in text. As in the Markdown dialect, the TeX may not start or end with a space
 * (`$5 and $6` stays text) and `$$` or an escaped `\$` does not open a formula.
 */
const INLINE_MATH = /(?:^|[^$\\])\$([^\s$](?:[^$]*[^\s$])?)\$$/

/** `$$x^2$$` typed as a whole paragraph. */
const BLOCK_MATH = /^\$\$([^$]+)\$\$$/

/** `$$` and a space, or `$$` and Enter, opens an empty display formula. */
const BLOCK_OPENER = /^\$\$\s$/

const latexOf = (node: PmNode): string => {
  const value: unknown = node.attrs["latex"]
  return typeof value === "string" ? value : ""
}

/**
 * Replaces the paragraph around `pos` with a display formula, in `tr`. An empty formula is left
 * selected (its view opens the source); otherwise the caret moves into the block after it, which
 * is created when there is none. `false` when the paragraph cannot become a formula there.
 */
const toMathBlock = (tr: Transaction, pos: number, type: NodeType, latex: string): boolean => {
  const $pos = tr.doc.resolve(pos)
  const index = $pos.index(-1)
  if ($pos.parent.type.name !== "paragraph") return false
  if (!$pos.node(-1).canReplaceWith(index, index + 1, type)) return false
  const formulaAt = $pos.before()
  tr.replaceWith(formulaAt, $pos.after(), type.create({ latex }))
  if (latex === "") {
    tr.setSelection(NodeSelection.create(tr.doc, formulaAt))
    return true
  }
  const after = formulaAt + (tr.doc.nodeAt(formulaAt)?.nodeSize ?? 0)
  if (tr.doc.resolve(after).nodeAfter?.isTextblock !== true) {
    const paragraph = tr.doc.type.schema.nodes["paragraph"]
    if (paragraph !== undefined) tr.insert(after, paragraph.create())
  }
  tr.setSelection(Selection.near(tr.doc.resolve(after + 1)))
  return true
}

/** Moves the caret just past the formula at `getPos()` and gives the editor focus back. */
const leave = (editor: Editor, getPos: NodeViewProps["getPos"], size: number) => {
  const pos = getPos()
  if (typeof pos !== "number") return
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.setSelection(Selection.near(tr.doc.resolve(Math.min(pos + size, tr.doc.content.size))))
      return true
    })
    .run()
}

/**
 * The editor's view of a formula: KaTeX output that opens its TeX source on click (or Enter when
 * selected). The source commits on Enter (inline), ⌘/Ctrl+Enter (display) or when focus leaves;
 * Escape cancels; committing an empty source removes the formula. Read-only editors only render.
 */
const MathView = (props: NodeViewProps & { readonly display: boolean }) => {
  const { t } = useLingui()
  const { node, editor, getPos, selected, updateAttributes, deleteNode, display } = props
  const latex = latexOf(node)
  const [editing, setEditing] = useState(latex === "" && editor.isEditable)
  /** The source as typed, for the live preview of display math. */
  const [draft, setDraft] = useState(latex)
  const wrapper = useRef<HTMLElement>(null)
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  // Committing moves focus back to the editor, which blurs the field: finish only once.
  const open = useRef(editing)

  const start = () => {
    if (!editor.isEditable) return
    open.current = true
    setDraft(latex)
    setEditing(true)
  }

  useEffect(() => {
    const element = wrapper.current
    if (element === null) return
    element.addEventListener(EDIT_EVENT, start)
    return () => element.removeEventListener(EDIT_EVENT, start)
  })

  useEffect(() => {
    if (editing) field.current?.focus()
  }, [editing])

  /** Saves `value`, or keeps the stored source when `null`. */
  const finish = (value: string | null) => {
    if (!open.current) return
    open.current = false
    setEditing(false)
    const next = value ?? latex
    if (next.trim() === "") {
      deleteNode()
      editor.commands.focus()
      return
    }
    if (next !== latex) updateAttributes({ latex: next })
    leave(editor, getPos, node.nodeSize)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault()
      finish(latex === "" ? "" : null)
    } else if (event.key === "Enter" && (!display || event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      finish(field.current?.value ?? latex)
    }
  }

  // Uncontrolled: the field owns its text; `draft` only feeds the preview and the field's size.
  const fieldProps = {
    ref: field,
    "aria-label": t`Formula (TeX)`,
    className: "math-source-input",
    defaultValue: latex,
    spellCheck: false,
    onInput: (event: FormEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setDraft(event.currentTarget.value),
    onKeyDown,
    onBlur: () => finish(field.current?.value ?? latex),
  }
  const Tag = display ? "div" : "span"
  return (
    <NodeViewWrapper
      as={Tag}
      ref={wrapper}
      data-math-view=""
      className={`math-view${selected ? " math-view-selected" : ""}`}
    >
      {editing ? (
        <Tag className="math-editor" contentEditable={false}>
          {display ? (
            <>
              <textarea
                {...fieldProps}
                rows={Math.min(Math.max(draft.split("\n").length, 2), 12)}
              />
              {draft.trim() === "" ? null : <MathTex latex={draft} display />}
            </>
          ) : (
            <input {...fieldProps} size={Math.max(draft.length, 4)} />
          )}
        </Tag>
      ) : (
        <Tag
          contentEditable={false}
          onClick={start}
          {...(editor.isEditable ? { title: t`Click to edit the formula` } : {})}
        >
          <MathTex latex={latex} display={display} />
        </Tag>
      )}
    </NodeViewWrapper>
  )
}

const InlineView = (props: NodeViewProps) => <MathView {...props} display={false} />
const BlockView = (props: NodeViewProps) => <MathView {...props} display />

/** Enter on a selected formula opens its source. */
const editSelected = (editor: Editor): boolean => {
  const { selection } = editor.state
  if (!(selection instanceof NodeSelection) || !editor.isEditable) return false
  const name = selection.node.type.name
  if (name !== "mathInline" && name !== "mathBlock") return false
  const dom = editor.view.nodeDOM(selection.from)
  const view = dom instanceof HTMLElement ? dom.querySelector("[data-math-view]") : null
  if (view === null) return false
  view.dispatchEvent(new CustomEvent(EDIT_EVENT))
  return true
}

/** Inline formulas with their KaTeX view and the `$x$` input rule. */
export const mathInlineNode = MathInline.extend({
  addNodeView() {
    return ReactNodeViewRenderer(InlineView)
  },
  addInputRules() {
    return [
      new InputRule({
        find: INLINE_MATH,
        handler: ({ state, range, match }) => {
          const latex = match[1] ?? ""
          // The range ends after the typed closing `$`; the prefix character is kept.
          const from = range.to - latex.length - 2
          state.tr.replaceWith(from, range.to, this.type.create({ latex }))
        },
      }),
    ]
  },
})

/** Display formulas with their KaTeX view and the `$$` input rules. */
export const mathBlockNode = MathBlock.extend({
  addNodeView() {
    return ReactNodeViewRenderer(BlockView)
  },
  addInputRules() {
    return [
      new InputRule({
        find: BLOCK_MATH,
        handler: ({ state, range, match }) => {
          const latex = (match[1] ?? "").trim()
          if (latex === "" || !toMathBlock(state.tr, range.from, this.type, latex)) return null
        },
      }),
      new InputRule({
        find: BLOCK_OPENER,
        handler: ({ state, range }) => {
          if (!toMathBlock(state.tr, range.from, this.type, "")) return null
        },
      }),
    ]
  },
  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        if (editSelected(editor)) return true
        const { state, view } = editor
        const { $from, empty } = state.selection
        if (!empty || $from.parent.textContent !== "$$" || $from.parentOffset !== 2) return false
        const tr = state.tr
        if (!toMathBlock(tr, $from.pos, this.type, "")) return false
        view.dispatch(tr.scrollIntoView())
        return true
      },
    }
  },
})
