/**
 * The Tiptap extensions shared by the web editor and the server. Headless-safe: nothing here needs
 * a DOM, so the server builds the schema and transforms Yjs state with the same list.
 *
 * `undoRedo` is off: the collaborative editor undoes through `Y.UndoManager` instead.
 */
import { Extension, Node, mergeAttributes } from "@tiptap/core"
import { Document } from "@tiptap/extension-document"
import { Highlight } from "@tiptap/extension-highlight"
import Image from "@tiptap/extension-image"
import { TableKit } from "@tiptap/extension-table"
import { TaskItem } from "@tiptap/extension-task-item"
import { TaskList } from "@tiptap/extension-task-list"
import StarterKit from "@tiptap/starter-kit"

/** A user, team, task, doc, message, event or project, referenced inline by id. */
export const Mention = Node.create({
  name: "mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes() {
    return {
      id: { default: null },
      type: { default: "user" },
      label: { default: null },
    }
  },
  parseHTML() {
    return [{ tag: "span[data-mention]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    const label = typeof node.attrs.label === "string" ? node.attrs.label : String(node.attrs.id)
    return ["span", mergeAttributes(HTMLAttributes, { "data-mention": "" }), `@${label}`]
  },
  renderText({ node }) {
    const label = typeof node.attrs.label === "string" ? node.attrs.label : String(node.attrs.id)
    return `@${label}`
  },
})

/** A live embed of a task: status, assignee and due date are read from the task. */
export const TaskEmbed = Node.create({
  name: "taskEmbed",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return { taskId: { default: null } }
  },
  parseHTML() {
    return [{ tag: "div[data-task-embed]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-task-embed": "" }),
      `task ${node.attrs.taskId}`,
    ]
  },
})

/** A file attached to the doc; the bytes are served by `/files/<id>`. */
export const FileAttachment = Node.create({
  name: "fileAttachment",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      fileId: { default: null },
      name: { default: "" },
      size: { default: 0 },
    }
  },
  parseHTML() {
    return [{ tag: "div[data-file-attachment]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-file-attachment": "" }),
      String(node.attrs.name),
    ]
  },
})

/** Obsidian's callout types. The first four are the editor's original kinds. */
export const CALLOUT_TYPES = [
  "info",
  "warning",
  "success",
  "danger",
  "note",
  "abstract",
  "todo",
  "tip",
  "question",
  "failure",
  "bug",
  "example",
  "quote",
] as const
export type CalloutType = (typeof CALLOUT_TYPES)[number]

/** Obsidian's alternative names for callout types. */
export const CALLOUT_ALIASES: Readonly<Record<string, CalloutType>> = {
  summary: "abstract",
  tldr: "abstract",
  hint: "tip",
  important: "tip",
  check: "success",
  done: "success",
  help: "question",
  faq: "question",
  caution: "warning",
  attention: "warning",
  fail: "failure",
  missing: "failure",
  error: "danger",
  cite: "quote",
}

/**
 * The kind a callout renders as. The stored `type` is kept verbatim (so Markdown round-trips), and
 * aliases resolve to their type; anything unknown renders as `note`.
 */
export const calloutKind = (type: unknown): CalloutType => {
  if (typeof type !== "string") return "note"
  const known = (CALLOUT_TYPES as ReadonlyArray<string>).find((kind) => kind === type)
  return (known as CalloutType | undefined) ?? CALLOUT_ALIASES[type] ?? "note"
}

/**
 * A highlighted block of content with a kind that sets its colour, an optional title, and
 * optional folding (`folded` only applies when `foldable`).
 */
export const Callout = Node.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes() {
    return {
      type: {
        default: "info",
        parseHTML: (element) => element.getAttribute("data-type") ?? "info",
      },
      title: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-title"),
        renderHTML: (attrs) => (attrs.title === null ? {} : { "data-title": attrs.title }),
      },
      foldable: {
        default: false,
        parseHTML: (element) => element.hasAttribute("data-foldable"),
        renderHTML: (attrs) => (attrs.foldable === true ? { "data-foldable": "" } : {}),
      },
      folded: {
        default: false,
        parseHTML: (element) => element.hasAttribute("data-folded"),
        renderHTML: (attrs) => (attrs.folded === true ? { "data-folded": "" } : {}),
      },
    }
  },
  parseHTML() {
    return [{ tag: "aside[data-callout]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "aside",
      mergeAttributes(HTMLAttributes, { "data-callout": "", "data-type": node.attrs.type }),
      0,
    ]
  },
})

/** A footnote reference, `[^id]`; its text lives in the `footnote` with the same id. */
export const FootnoteRef = Node.create({
  name: "footnoteRef",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return { id: { default: "", parseHTML: (element) => element.getAttribute("data-id") ?? "" } }
  },
  parseHTML() {
    return [{ tag: "sup[data-footnote-ref]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "sup",
      mergeAttributes(HTMLAttributes, { "data-footnote-ref": "", "data-id": node.attrs.id }),
      String(node.attrs.id),
    ]
  },
  renderText({ node }) {
    return `[^${String(node.attrs.id)}]`
  },
})

/** The footnote section; the document schema keeps it last. */
export const Footnotes = Node.create({
  name: "footnotes",
  content: "footnote+",
  isolating: true,
  parseHTML() {
    return [{ tag: "section[data-footnotes]" }]
  },
  renderHTML({ HTMLAttributes }) {
    return ["section", mergeAttributes(HTMLAttributes, { "data-footnotes": "" }), 0]
  },
})

/** One footnote's text, `[^id]: …`. */
export const Footnote = Node.create({
  name: "footnote",
  content: "block+",
  defining: true,
  addAttributes() {
    return { id: { default: "", parseHTML: (element) => element.getAttribute("data-id") ?? "" } }
  },
  parseHTML() {
    return [{ tag: "div[data-footnote]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-footnote": "", "data-id": node.attrs.id }),
      0,
    ]
  },
})

/** Inline TeX, `$…$`. Rendered by the client. */
export const MathInline = Node.create({
  name: "mathInline",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return {
      latex: { default: "", parseHTML: (element) => element.getAttribute("data-latex") ?? "" },
    }
  },
  parseHTML() {
    return [{ tag: "span[data-math-inline]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-math-inline": "", "data-latex": node.attrs.latex }),
      String(node.attrs.latex),
    ]
  },
  renderText({ node }) {
    return String(node.attrs.latex)
  },
})

/** Display TeX, `$$…$$`. Rendered by the client. */
export const MathBlock = Node.create({
  name: "mathBlock",
  group: "block",
  atom: true,
  addAttributes() {
    return {
      latex: { default: "", parseHTML: (element) => element.getAttribute("data-latex") ?? "" },
    }
  },
  parseHTML() {
    return [{ tag: "div[data-math-block]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-math-block": "", "data-latex": node.attrs.latex }),
      String(node.attrs.latex),
    ]
  },
})

/** What a wikilink or embed can point at. */
export const WIKILINK_TARGETS = ["doc", "task", "user", "channel", "event", "file"] as const
export type WikilinkTarget = (typeof WIKILINK_TARGETS)[number]

const targetAttrs = () => ({
  targetType: { default: "doc" },
  /** `null` while the link is unresolved: only `title` is known. */
  targetId: { default: null },
  /** A heading id, or `^` and a block id. */
  anchor: { default: null },
  /** The target's last known title, shown while unresolved and written by portable export. */
  title: { default: "" },
})

/** `[[Title#anchor|alias]]`: a link to a doc (or heading or block in it) or another entity. */
export const Wikilink = Node.create({
  name: "wikilink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes() {
    return { ...targetAttrs(), alias: { default: null } }
  },
  parseHTML() {
    return [{ tag: "span[data-wikilink]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-wikilink": "" }),
      String(node.attrs.alias ?? node.attrs.title),
    ]
  },
  renderText({ node }) {
    return String(node.attrs.alias ?? node.attrs.title)
  },
})

/** `![[Title#anchor]]`: a read-only transclusion of a doc, a section of it, or a file. */
export const Embed = Node.create({
  name: "embed",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return targetAttrs()
  },
  parseHTML() {
    return [{ tag: "div[data-embed]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-embed": "" }), String(node.attrs.title)]
  },
})

/** `#area/sub-tag`. The path is lowercase letters, digits, `_`, `-`, with `/` between levels. */
export const Tag = Node.create({
  name: "tag",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes() {
    return {
      path: { default: "", parseHTML: (element) => element.getAttribute("data-path") ?? "" },
    }
  },
  parseHTML() {
    return [{ tag: "span[data-tag]" }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-tag": "", "data-path": node.attrs.path }),
      `#${String(node.attrs.path)}`,
    ]
  },
  renderText({ node }) {
    return `#${String(node.attrs.path)}`
  },
})

/** Block types that carry a stable `id`, the target of `[[Doc#^id]]` links and embeds. */
export const BLOCK_ID_TYPES = [
  "heading",
  "paragraph",
  "blockquote",
  "listItem",
  "taskItem",
  "callout",
  "codeBlock",
  "table",
  "mathBlock",
  "embed",
] as const

/** The `id` attribute of `BLOCK_ID_TYPES`; `null` until one is assigned. */
export const BlockId = Extension.create({
  name: "blockId",
  addGlobalAttributes() {
    return [
      {
        types: [...BLOCK_ID_TYPES],
        attributes: {
          id: {
            default: null,
            parseHTML: (element) => element.getAttribute("data-id"),
            renderHTML: (attrs) => (attrs.id === null ? {} : { "data-id": attrs.id }),
          },
        },
      },
    ]
  },
})

/** Footnotes, when present, come after every other block. */
const DocumentWithFootnotes = Document.extend({ content: "block+ footnotes?" })

/** Images may only show stored files served by the files route; the server sanitiser enforces it too. */
export const STORED_FILE_SRC =
  /^\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Pasted or dropped HTML keeps only images of stored files; others are dropped on parse. */
const StoredImage = Image.extend({
  parseHTML() {
    return [
      {
        tag: "img[src]",
        getAttrs: (element) =>
          STORED_FILE_SRC.test(element.getAttribute("src") ?? "") ? null : false,
      },
    ]
  },
})

export const extensions = [
  StarterKit.configure({
    undoRedo: false,
    document: false,
    // The footnote section stays last; nothing is appended after it.
    trailingNode: { notAfter: ["footnotes"] },
  }),
  DocumentWithFootnotes,
  Highlight,
  TaskList,
  TaskItem.configure({ nested: true }),
  TableKit,
  StoredImage,
  Mention,
  TaskEmbed,
  FileAttachment,
  Callout,
  Footnotes,
  Footnote,
  FootnoteRef,
  MathInline,
  MathBlock,
  Wikilink,
  Embed,
  Tag,
  BlockId,
]
