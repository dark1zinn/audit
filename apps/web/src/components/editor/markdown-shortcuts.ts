import { Extension, InputRule } from "@tiptap/core"
import { Fragment, type Node as PmNode } from "@tiptap/pm/model"
import { TextSelection } from "@tiptap/pm/state"

/** A fence typed on its own line: ``` or ~~~, with an optional language. */
const FENCE = /^(?:```|~~~)([\w+#.-]*)$/

/**
 * Markdown typing the schema's own input rules miss:
 *
 * - `- [ ] ` / `- [x] ` turns the bullet item into a task item (the task rule only wraps plain
 *   paragraphs, so inside a bullet list the brackets stayed as text). Items before and after stay
 *   in their bullet lists;
 * - Enter after a fence line (```` ```ts ````) opens a code block (the code block rule only fires
 *   on a typed space).
 */
export const MarkdownShortcuts = Extension.create({
  name: "markdownShortcuts",
  // Before the task item's own rule, which deletes the brackets even when it cannot wrap them.
  priority: 200,

  addInputRules() {
    return [
      new InputRule({
        find: /^\[([ xX])\]\s$/,
        handler: ({ state, range, match }) => {
          const { taskList, taskItem } = state.schema.nodes
          const $from = state.doc.resolve(range.from)
          if (taskList === undefined || taskItem === undefined || $from.depth < 3) return null
          const item = $from.node(-1)
          const list = $from.node(-2)
          if (item.type.name !== "listItem" || list.type.name !== "bulletList") return null
          if ($from.index(-1) !== 0) return null

          const index = $from.index(-2)
          const items: PmNode[] = []
          list.forEach((child) => items.push(child))
          const tr = state.tr.delete(range.from, range.to)
          const remaining = tr.doc.resolve(tr.mapping.map(range.from)).node(-1)
          const before = items.slice(0, index)
          const after = items.slice(index + 1)
          const task = taskList.create(
            null,
            taskItem.create({ checked: match[1] !== " " }, remaining.content),
          )
          const parts = [
            ...(before.length > 0 ? [list.copy(Fragment.from(before))] : []),
            task,
            ...(after.length > 0 ? [list.copy(Fragment.from(after))] : []),
          ]
          const start = tr.mapping.map($from.before(-2))
          tr.replaceWith(start, tr.mapping.map($from.after(-2)), parts)
          // Into the task item's paragraph: list, item and paragraph each open one position.
          const caret = start + (before.length > 0 ? (parts[0]?.nodeSize ?? 0) : 0) + 3
          tr.setSelection(TextSelection.create(tr.doc, caret))
        },
      }),
    ]
  },

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const { state, view } = editor
        const { $from, empty } = state.selection
        const block = $from.parent
        if (
          !empty ||
          block.type.name !== "paragraph" ||
          $from.parentOffset !== block.content.size
        ) {
          return false
        }
        const fence = FENCE.exec(block.textContent)
        const codeBlock = state.schema.nodes["codeBlock"]
        if (fence === null || codeBlock === undefined) return false
        const language = fence[1] ?? ""
        const tr = state.tr.replaceWith(
          $from.before(),
          $from.after(),
          codeBlock.create(language === "" ? null : { language }),
        )
        tr.setSelection(TextSelection.create(tr.doc, $from.before() + 1))
        view.dispatch(tr.scrollIntoView())
        return true
      },
    }
  },
})
