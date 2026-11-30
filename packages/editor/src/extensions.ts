/**
 * The Tiptap extensions shared by the web editor and the server. Headless-safe: nothing here needs
 * a DOM, so the server builds the schema and transforms Yjs state with the same list.
 *
 * `undoRedo` is off: the collaborative editor undoes through `Y.UndoManager` instead.
 */
import {
  Node,
  type NodeWithPos,
  combineTransactionSteps,
  findChildren,
  findChildrenInRange,
  getChangedRanges,
  mergeAttributes,
} from "@tiptap/core"
import { Document } from "@tiptap/extension-document"
import { Highlight } from "@tiptap/extension-highlight"
import Image from "@tiptap/extension-image"
import { TableKit } from "@tiptap/extension-table"
import { TaskItem } from "@tiptap/extension-task-item"
import { TaskList } from "@tiptap/extension-task-list"
import { UniqueID } from "@tiptap/extension-unique-id"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state"
import type { EditorView } from "@tiptap/pm/view"
import StarterKit from "@tiptap/starter-kit"
import { ySyncPluginKey } from "@tiptap/y-tiptap"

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

const BLOCK_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

/** A fresh block id: six random lowercase letters and digits, like Obsidian's (`a1b2c3`). */
export const newBlockId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(6))
  let id = ""
  for (const byte of bytes) id += BLOCK_ID_ALPHABET[byte % BLOCK_ID_ALPHABET.length]
  return id
}

/**
 * The `id` attribute of `BLOCK_ID_TYPES` (`null` until assigned), generated by Tiptap's Unique ID
 * extension: a new block gets an id as it is created, and a split, pasted or duplicated block whose
 * id is already taken gets a new one. Ids are never generated for remote (Yjs) changes, so each id
 * is written once, by the client that made the block. Existing docs are not rewritten on load: the
 * first local edit gives every block without an id (and every duplicate) a fresh one, in a
 * transaction of its own right after that edit and outside the undo history, so undoing the edit
 * undoes only the edit and the ids stay. Editors that must not write ids (task descriptions, chat)
 * set `updateDocument: false`.
 */
export const BlockId = UniqueID.extend({
  name: "blockId",
  // The upstream extension assigns ids when the editor is created or first synced, which would
  // make every viewer write to the doc on open. Ids are assigned on the first local edit instead.
  onCreate() {},
  addProseMirrorPlugins() {
    // `extend` binds the upstream plugins as `parent`; Tiptap's types do not declare it here.
    const self = this as unknown as { readonly parent?: () => Plugin[] }
    const plugins = self.parent?.() ?? []
    if (!this.options.updateDocument) return plugins
    const storage = this.storage as { needsInitialIdGeneration: boolean; swept?: boolean }
    storage.needsInitialIdGeneration = false
    const types = new Set(this.options.types === "all" ? [] : this.options.types)
    const { attributeName, generateID } = this.options
    const isBlock = (node: ProseMirrorNode) => types.has(node.type.name)
    const idOf = (node: ProseMirrorNode): unknown => node.attrs[attributeName]

    /** On the first local edit: every block without an id, and every repeat of an id. */
    const unassigned = (doc: ProseMirrorNode) => {
      const seen = new Set<unknown>()
      return findChildren(doc, isBlock).filter(({ node }) => {
        const id = idOf(node)
        if (id === null || seen.has(id)) return true
        seen.add(id)
        return false
      })
    }

    /**
     * Blocks the transactions inserted with an id another block already has: Markdown pasted with
     * `^id`s, or content inserted programmatically. (Upstream only compares the changed blocks.)
     */
    const repeated = (
      transactions: ReadonlyArray<Transaction>,
      oldDoc: ProseMirrorNode,
      doc: ProseMirrorNode,
    ) => {
      const transform = combineTransactionSteps(oldDoc, [...transactions])
      const inverse = transform.mapping.invert()
      const inserted = new Map<number, NodeWithPos>()
      for (const { newRange } of getChangedRanges(transform)) {
        for (const entry of findChildrenInRange(doc, newRange, isBlock)) {
          if (idOf(entry.node) !== null && inverse.mapResult(entry.pos).deletedAfter) {
            inserted.set(entry.pos, entry)
          }
        }
      }
      if (inserted.size === 0) return []
      const counts = new Map<unknown, number>()
      for (const { node } of findChildren(doc, isBlock)) {
        counts.set(idOf(node), (counts.get(idOf(node)) ?? 0) + 1)
      }
      return [...inserted.values()].filter(({ node }) => (counts.get(idOf(node)) ?? 0) > 1)
    }

    /** Gives every block without an id (and every repeat) one, as its own non-history change. */
    const sweepAll = (view: EditorView) => {
      const blocks = unassigned(view.state.doc)
      if (blocks.length === 0) return
      const { tr } = view.state
      for (const { node, pos } of blocks) {
        tr.setNodeMarkup(pos, undefined, {
          ...node.attrs,
          [attributeName]: generateID({ node, pos }),
        })
      }
      tr.setStoredMarks(view.state.storedMarks)
      tr.setMeta("addToHistory", false)
      view.dispatch(tr)
    }

    let current: EditorView | null = null
    const sweep = new Plugin({
      key: new PluginKey("blockIdSweep"),
      view: (view) => {
        current = view
        return {
          destroy: () => {
            current = null
          },
        }
      },
      appendTransaction: (transactions, oldState, newState) => {
        if (!transactions.some((transaction) => transaction.docChanged)) return null
        // Remote edits and the initial sync carry the ids their authors assigned. Compared by key
        // object: the key's string ("y-sync$", "y-sync$1", …) depends on how many y-prosemirror
        // copies registered a "y-sync" key first (the Hocuspocus transformer brings one).
        if (transactions.some((transaction) => transaction.getMeta(ySyncPluginKey) !== undefined)) {
          return null
        }
        if (storage.swept !== true) {
          storage.swept = true
          // After the edit has been applied and recorded (Yjs reads the doc once the view has
          // updated): appended here, the ids would share the edit's history entry, and marking
          // them non-history would drop the edit from it too.
          queueMicrotask(() => {
            if (current !== null && !current.isDestroyed) sweepAll(current)
          })
          return null
        }
        // Pasted or inserted blocks repeating an id: part of the same change, undone with it.
        const blocks = repeated(transactions, oldState.doc, newState.doc)
        if (blocks.length === 0) return null
        const { tr } = newState
        for (const { node, pos } of blocks) {
          tr.setNodeMarkup(pos, undefined, {
            ...node.attrs,
            [attributeName]: generateID({ node, pos }),
          })
        }
        tr.setStoredMarks(newState.tr.storedMarks)
        return tr
      },
    })
    // Upstream gives the blocks an edit touches an id in the edit itself; before the first sweep
    // those are old blocks, whose ids must not be undone with the edit, so the sweep gives them.
    const held = plugins.map((plugin) => {
      const append = plugin.spec.appendTransaction
      if (append === undefined) return plugin
      return new Plugin({
        ...plugin.spec,
        appendTransaction: (transactions, oldState, newState) =>
          storage.swept === true ? append(transactions, oldState, newState) : null,
      })
    })
    return [...held, sweep]
  },
}).configure({ types: [...BLOCK_ID_TYPES], attributeName: "id", generateID: newBlockId })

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
