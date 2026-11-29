import { Extension } from "@tiptap/core"
import { Slice } from "@tiptap/pm/model"
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state"
import { STORED_FILE_SRC } from "@audit/editor/extensions"
import { childrenOf, stringAttr, type JsonNode } from "@audit/editor/json"
import { jsonToMarkdown, markdownToJson } from "@audit/editor/markdown"
import { sanitizeRichDoc } from "@audit/editor/sanitize"

/** Block syntax at the start of a line: headings, quotes, lists, task lists, fences, tables, rules. */
const BLOCK_SYNTAX =
  /^ {0,3}(?:#{1,6}[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t]|```|~~~|\|.*\|[ \t]*$|(?:-{3,}|\*{3,}|_{3,})[ \t]*$)/m
/** Inline syntax: strong, strike, highlight, code, links, images and wikilinks. */
const INLINE_SYNTAX =
  /\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|==[^=\n]+==|`[^`\n]+`|!?\[[^\]\n]+\]\([^)\s]+\)|\[\[[^\]\n]+\]\]/
/** HTML that carries structure: a copy from a web page or from an editor, not a code editor. */
const STRUCTURED_HTML =
  /data-pm-slice|<(?:h[1-6]|ul|ol|li|table|blockquote|pre|a|strong|b|em|i|img|code|p)[\s>]/i

/** Whether pasted plain text reads as Markdown rather than prose. */
export const looksLikeMarkdown = (text: string): boolean =>
  BLOCK_SYNTAX.test(text) || INLINE_SYNTAX.test(text)

/**
 * Images may only show stored files (the server drops the rest), so a pasted `![alt](url)` to
 * another site becomes a link to it instead of disappearing.
 */
const keepForeignImagesAsLinks = (node: JsonNode, inline: boolean): JsonNode => {
  if (node.type === "image") {
    const src = stringAttr(node, "src")
    if (!STORED_FILE_SRC.test(src)) {
      const text: JsonNode = {
        type: "text",
        text: stringAttr(node, "alt") || src,
        marks: [{ type: "link", attrs: { href: src } }],
      }
      return inline ? text : { type: "paragraph", content: [text] }
    }
  }
  if (node.content === undefined) return node
  const textblock = node.type === "paragraph" || node.type === "heading"
  return {
    ...node,
    content: childrenOf(node).map((child) => keepForeignImagesAsLinks(child, textblock)),
  }
}

/**
 * Pasted Markdown as a document the server will accept unchanged, or `null` when it cannot be
 * stored (the paste then falls back to plain text).
 */
export const markdownForPaste = (markdown: string): JsonNode | null => {
  try {
    return sanitizeRichDoc(keepForeignImagesAsLinks(markdownToJson(markdown), false), "doc")
  } catch {
    return null
  }
}

/**
 * Pasting text that reads as Markdown inserts it formatted. Structured HTML on the clipboard (from
 * a web page or another editor) keeps the default rich paste, plain prose stays plain, and code
 * blocks always take text as is.
 */
export const MarkdownPaste = Extension.create({
  name: "markdownPaste",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("markdownPaste"),
        props: {
          handlePaste: (view, event) => {
            const data = event.clipboardData
            if (data === null || data.files.length > 0) return false
            if (view.state.selection.$from.parent.type.spec.code === true) return false
            const html = data.getData("text/html")
            if (html !== "" && STRUCTURED_HTML.test(html)) return false
            const text = data.getData("text/plain")
            if (!looksLikeMarkdown(text)) return false
            const doc = markdownForPaste(text)
            if (doc === null) return false
            const node = view.state.schema.nodeFromJSON(doc)
            view.dispatch(
              view.state.tr
                .replaceSelection(Slice.maxOpen(node.content))
                .setMeta("uiEvent", "paste")
                .scrollIntoView(),
            )
            return true
          },
        },
      }),
    ]
  },
})

/** Portable Markdown of a document (what Obsidian and other tools read). */
export const toMarkdown = (doc: JsonNode): string => jsonToMarkdown(doc)

/**
 * The selection as a document: blocks keep their parents (a list item stays in its list); text
 * inside one block becomes a paragraph, or stays code inside a code block. Empty selection: the
 * whole document.
 */
export const selectionDoc = (state: EditorState): JsonNode => {
  const { from, to, $from, empty } = state.selection
  if (empty) return state.doc.toJSON() as JsonNode
  const shared = $from.node($from.sharedDepth(to))
  if (shared.isTextblock) {
    const content = state.doc.slice(from, to).content
    const block = shared.type.spec.code === true ? shared.copy(content) : null
    return {
      type: "doc",
      content: [
        block === null
          ? { type: "paragraph", content: content.toJSON() as JsonNode[] }
          : (block.toJSON() as JsonNode),
      ],
    }
  }
  const content = state.doc.slice(from, to, true).content
  return { type: "doc", content: content.toJSON() as JsonNode[] }
}
