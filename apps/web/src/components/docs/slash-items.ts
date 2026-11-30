import { t } from "@lingui/core/macro"
import type { Range } from "@tiptap/core"
import type { SlashItem } from "./slash.ts"

/** What the slash menu asks the doc editor to do outside the document itself. */
export interface SlashActions {
  /** Opens the file picker for an image, inserting at `range` once a file is chosen. */
  readonly pickImage: (range: Range) => void
  /** Opens the file picker for an attachment, inserting at `range` once a file is chosen. */
  readonly pickFile: (range: Range) => void
  /** Opens the task dialog, embedding the chosen task at `range`. */
  readonly embedTask: (range: Range) => void
}

/**
 * The doc editor's slash commands, in menu order. Built on each render so titles follow the active
 * language; the block commands edit the document directly, the rest hand off to `actions`.
 */
export const docSlashItems = (actions: SlashActions): ReadonlyArray<SlashItem> => [
  {
    key: "h1",
    title: t`Heading 1`,
    keywords: ["h1", "title"],
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 1 }).run(),
  },
  {
    key: "h2",
    title: t`Heading 2`,
    keywords: ["h2"],
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 2 }).run(),
  },
  {
    key: "h3",
    title: t`Heading 3`,
    keywords: ["h3"],
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 3 }).run(),
  },
  {
    key: "bullets",
    title: t`Bulleted list`,
    keywords: ["ul", "list"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBulletList().run(),
  },
  {
    key: "numbers",
    title: t`Numbered list`,
    keywords: ["ol", "ordered"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleOrderedList().run(),
  },
  {
    key: "tasks",
    title: t`Checklist`,
    keywords: ["todo", "check"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleTaskList().run(),
  },
  {
    key: "quote",
    title: t`Quote`,
    keywords: ["blockquote"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleBlockquote().run(),
  },
  {
    key: "code",
    title: t`Code block`,
    keywords: ["pre", "snippet"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).toggleCodeBlock().run(),
  },
  {
    key: "divider",
    title: t`Divider`,
    keywords: ["hr", "line"],
    run: (editor, range) => editor.chain().focus().deleteRange(range).setHorizontalRule().run(),
  },
  {
    key: "table",
    title: t`Table`,
    keywords: ["grid"],
    run: (editor, range) =>
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .run(),
  },
  {
    key: "callout",
    title: t`Callout`,
    keywords: ["note", "info", "warning"],
    run: (editor, range) =>
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: "callout",
          attrs: { type: "info" },
          content: [{ type: "paragraph" }],
        })
        .run(),
  },
  {
    key: "image",
    title: t`Image`,
    keywords: ["picture", "upload"],
    run: (_editor, range) => actions.pickImage(range),
  },
  {
    key: "file",
    title: t`File attachment`,
    keywords: ["upload", "attach"],
    run: (_editor, range) => actions.pickFile(range),
  },
  {
    key: "task",
    title: t`Embed task`,
    keywords: ["ticket", "issue"],
    run: (_editor, range) => actions.embedTask(range),
  },
  {
    key: "embed",
    title: t`Embed doc or section`,
    keywords: ["transclude", "include", "note", "heading"],
    // Types the trigger, so the ![[ picker opens with its doc, heading and block rows.
    run: (editor, range) => editor.chain().focus().deleteRange(range).insertContent("![[").run(),
  },
]
