/**
 * Wikilinks, embeds and anchors in a stored document: what `references` and `doc_anchors` are
 * derived from, and the rewrites that resolve or unresolve link targets.
 */
import { BLOCK_ID_TYPES } from "./extensions.ts"
import { type JsonNode, childrenOf, isJsonNode, stringAttr } from "./json.ts"
import { SNIPPET_MAX } from "./mentions.ts"
import { jsonToText } from "./text.ts"

/** The node types that link to another entity by id (or, unresolved, by title). */
export const LINK_NODE_TYPES = ["wikilink", "embed"] as const
export type LinkNodeType = (typeof LINK_NODE_TYPES)[number]

/** The target attributes of a `wikilink` or `embed` node. */
export interface LinkTarget {
  readonly targetType: string
  /** `null` while the link is unresolved: only `title` is known. */
  readonly targetId: string | null
  /** A heading id, or `^` and a block id; for unresolved links, possibly the heading text. */
  readonly anchor: string | null
  readonly title: string
}

/** A link in a document, with the text of the block it sits in. */
export interface DocLink extends LinkTarget {
  readonly kind: LinkNodeType
  /** The text of the block the link sits in, at most `SNIPPET_MAX` characters. */
  readonly snippet: string
}

const isLinkType = (type: string | undefined): type is LinkNodeType =>
  type === "wikilink" || type === "embed"

const nullableString = (node: JsonNode, name: string): string | null => {
  const value = node.attrs?.[name]
  return typeof value === "string" && value.length > 0 ? value : null
}

/** The target of a `wikilink` or `embed` node. */
export const linkTargetOf = (node: JsonNode): LinkTarget => ({
  targetType: stringAttr(node, "targetType", "doc"),
  targetId: nullableString(node, "targetId"),
  anchor: nullableString(node, "anchor"),
  title: stringAttr(node, "title"),
})

const snippetOf = (block: JsonNode): string => jsonToText(block).slice(0, SNIPPET_MAX)

/**
 * Every distinct wikilink and embed in a document, in document order. A link is identified by its
 * kind, its target (the id, or the title while unresolved) and its anchor. Links to the doc itself
 * (`[[#^id]]`, no id and no title) are left out: they name no other entity.
 */
export const extractLinks = (json: unknown): DocLink[] => {
  if (!isJsonNode(json)) return []
  const found = new Map<string, DocLink>()
  const walk = (node: JsonNode, block: JsonNode): void => {
    if (isLinkType(node.type)) {
      const target = linkTargetOf(node)
      if (target.targetId === null && target.title.length === 0) return
      const key = `${node.type}\u0000${target.targetId ?? `\u0000${target.title}`}\u0000${target.anchor ?? ""}`
      if (!found.has(key)) {
        found.set(key, {
          kind: node.type,
          ...target,
          snippet: snippetOf(node.type === "embed" ? node : block),
        })
      }
      return
    }
    const children = childrenOf(node)
    // The nearest ancestor holding inline content supplies the snippet.
    const inline = children.some((child) => child.type === "text" || isLinkType(child.type))
    for (const child of children) walk(child, inline ? node : block)
  }
  walk(json, json)
  return [...found.values()]
}

export type AnchorKind = "heading" | "block"

/** A heading or block a link can point at. */
export interface DocAnchor {
  /** The block's `id`. */
  readonly anchorId: string
  readonly kind: AnchorKind
  /** The heading text, or the first `SNIPPET_MAX` characters of the block. */
  readonly text: string
  /** Order in the document, from 0. */
  readonly position: number
}

const ID_TYPES = new Set<string>(BLOCK_ID_TYPES)

/** A block's text for anchor lists; embeds and display math show their title and TeX. */
const blockText = (node: JsonNode): string => {
  if (node.type === "embed") return stringAttr(node, "title").slice(0, SNIPPET_MAX)
  if (node.type === "mathBlock") return stringAttr(node, "latex").slice(0, SNIPPET_MAX)
  return snippetOf(node)
}

/**
 * Paragraphs that are not linked on their own: an item's first paragraph (the item's id is the
 * one links use) and table cells.
 */
const ownedParagraph = (node: JsonNode, parent: JsonNode, index: number) =>
  node.type === "paragraph" &&
  (((parent.type === "listItem" || parent.type === "taskItem") && index === 0) ||
    parent.type === "tableCell" ||
    parent.type === "tableHeader")

/** The headings and blocks with an id, in document order. The first block with an id wins. */
export const extractAnchors = (json: unknown): DocAnchor[] => {
  if (!isJsonNode(json)) return []
  const found = new Map<string, DocAnchor>()
  const walk = (node: JsonNode, parent: JsonNode, index: number): void => {
    const id = nullableString(node, "id")
    if (
      id !== null &&
      ID_TYPES.has(node.type ?? "") &&
      !found.has(id) &&
      !ownedParagraph(node, parent, index)
    ) {
      const heading = node.type === "heading"
      found.set(id, {
        anchorId: id,
        kind: heading ? "heading" : "block",
        text: heading ? jsonToText(node) : blockText(node),
        position: found.size,
      })
    }
    childrenOf(node).forEach((child, childIndex) => walk(child, node, childIndex))
  }
  walk(json, json, 0)
  return [...found.values()]
}

/**
 * The document with each wikilink and embed target passed through `change`. Returns the same
 * object when nothing changed, so callers can tell whether a rewrite happened.
 */
export const mapLinks = (
  json: JsonNode,
  change: (target: LinkTarget, kind: LinkNodeType) => LinkTarget,
): JsonNode => {
  const map = (node: JsonNode): JsonNode => {
    if (isLinkType(node.type)) {
      const before = linkTargetOf(node)
      const after = change(before, node.type)
      if (
        after.targetType === before.targetType &&
        after.targetId === before.targetId &&
        after.anchor === before.anchor &&
        after.title === before.title
      ) {
        return node
      }
      return { ...node, attrs: { ...node.attrs, ...after } }
    }
    const children = childrenOf(node)
    if (children.length === 0) return node
    const mapped = children.map(map)
    return mapped.every((child, index) => child === children[index])
      ? node
      : { ...node, content: mapped }
  }
  return map(json)
}
