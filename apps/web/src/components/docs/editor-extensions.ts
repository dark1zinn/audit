import type { AnyExtension } from "@tiptap/core"
import { Collaboration } from "@tiptap/extension-collaboration"
import { CollaborationCaret } from "@tiptap/extension-collaboration-caret"
import type { HocuspocusProvider } from "@hocuspocus/provider"
import type * as Y from "yjs"
import { Embed, extensions as sharedExtensions } from "@audit/editor/extensions"
import { isSafeHref } from "@audit/editor/sanitize"
import { MarkdownPaste } from "../editor/markdown-clipboard.ts"
import { MarkdownShortcuts } from "../editor/markdown-shortcuts.ts"
import { taskEmbedNode, fileAttachmentNode } from "./nodes.tsx"
import { embedNode } from "./embed-node.tsx"
import { mentionNode } from "../mentions/mention-node.tsx"
import { wikilinkNode } from "../mentions/wikilink-node.tsx"
import { mathBlockNode, mathInlineNode } from "../blocks/math-node.tsx"
import { MermaidPreview } from "../blocks/mermaid-preview.ts"

/** Shared schema extensions with the web's React node views; Y.UndoManager replaces undo/redo. */
const OVERRIDDEN = new Set([
  "mention",
  "wikilink",
  "taskEmbed",
  "fileAttachment",
  "mathInline",
  "mathBlock",
  "embed",
])

/**
 * The `link` mark's web behaviour; the schema is unchanged, so the server reads the same documents.
 * Links render as `a.rich-link` (styled by `rich-text.css`); typing `[text](url)` or pasting a URL
 * makes a link, a typed URL autolinks, and only destinations the server keeps are accepted.
 * Clicks are handled by `LinkNavigation`, not by the mark, so `openOnClick` is off.
 */
const linkOptions = {
  openOnClick: false,
  enableClickSelection: false,
  autolink: true,
  linkOnPaste: true,
  markdownLinks: true,
  HTMLAttributes: { class: "rich-link" },
  isAllowedUri: (url: string) => isSafeHref(url),
}

/**
 * Task descriptions and chat keep the ids they are given but do not generate block ids: only doc
 * blocks are link targets (`collabExtensions` turns generation on).
 */
export const baseExtensions = [
  ...sharedExtensions
    .filter((extension) => !OVERRIDDEN.has(extension.name))
    .map((extension): AnyExtension => {
      if (extension.name === "starterKit") return extension.configure({ link: linkOptions })
      if (extension.name === "blockId") return extension.configure({ updateDocument: false })
      return extension
    }),
  mentionNode,
  wikilinkNode,
  taskEmbedNode,
  fileAttachmentNode,
  mathInlineNode,
  mathBlockNode,
  embedNode,
  MarkdownPaste,
  MarkdownShortcuts,
  MermaidPreview,
]

/**
 * The chat composer's set: chat keeps a smaller subset, so Mermaid code stays code and an embed
 * stays its schema placeholder rather than loading its target.
 */
export const chatExtensions = baseExtensions
  .filter((extension) => extension.name !== MermaidPreview.name)
  .map((extension) => (extension.name === embedNode.name ? Embed : extension))

/**
 * Input rules the chat composer keeps: inline formatting, links, lists, quotes, code and task
 * keys (`ENG-142`). Headings and dividers stay out of quick messages (they still render when
 * pasted).
 */
export const CHAT_INPUT_RULES = [
  "bold",
  "italic",
  "strike",
  "code",
  "highlight",
  "link",
  "mathInline",
  "bulletList",
  "orderedList",
  "taskItem",
  "blockquote",
  "codeBlock",
  "mentionShortcuts",
  "markdownShortcuts",
]

export interface CollabUser {
  readonly name: string
  readonly color: string
}

/**
 * Extensions for a live document bound to `ydoc`, with caret presence over `provider`. Doc blocks
 * get stable ids (`BlockId`), the targets of heading and block links.
 */
export const collabExtensions = (ydoc: Y.Doc, provider: HocuspocusProvider, user: CollabUser) => [
  ...baseExtensions.map((extension) =>
    extension.name === "blockId" ? extension.configure({ updateDocument: true }) : extension,
  ),
  Collaboration.configure({ document: ydoc, field: "default" }),
  CollaborationCaret.configure({ provider, user }),
]
