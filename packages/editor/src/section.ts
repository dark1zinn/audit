/**
 * The part of a stored document an embed or a preview shows: the whole doc, a heading's section or
 * one block, as a `doc` node the read-only renderer takes.
 */
import { attr, childrenOf, isJsonNode, stringAttr, type JsonNode } from "./json.ts"

const LIST_TYPES: Readonly<Record<string, string>> = {
  listItem: "bulletList",
  taskItem: "taskList",
}

const headingLevel = (node: JsonNode): number => {
  const level = Number(attr(node, "level"))
  return Number.isInteger(level) ? level : 1
}

/**
 * A heading and the blocks after it up to the next heading of the same or a higher level, among
 * the heading's siblings.
 */
const headingSection = (siblings: ReadonlyArray<JsonNode>, index: number): JsonNode[] => {
  const heading = siblings[index]
  if (heading === undefined) return []
  const level = headingLevel(heading)
  const section = [heading]
  for (const next of siblings.slice(index + 1)) {
    if (next.type === "heading" && headingLevel(next) <= level) break
    section.push(next)
  }
  return section
}

/** A list item on its own, inside a list of its parent's kind (an ordered list keeps no start). */
const standalone = (node: JsonNode, parent: JsonNode): JsonNode => {
  const list = LIST_TYPES[node.type ?? ""]
  if (list === undefined) return node
  const type = parent.type === "orderedList" ? "orderedList" : list
  return { type, content: [node] }
}

/**
 * The content `anchor` names in `doc`: the whole doc when `anchor` is null; for a heading id, the
 * heading and its section; for a block id (with or without the leading `^`), that block. Null when
 * no heading or block has the id.
 */
export const sliceSection = (doc: unknown, anchor: string | null): JsonNode | null => {
  if (!isJsonNode(doc)) return null
  if (anchor === null || anchor === "") return { type: "doc", content: [...childrenOf(doc)] }
  const id = anchor.startsWith("^") ? anchor.slice(1) : anchor
  if (id === "") return null
  const find = (parent: JsonNode): JsonNode[] | null => {
    const children = childrenOf(parent)
    for (const [index, child] of children.entries()) {
      if (stringAttr(child, "id") === id) {
        return child.type === "heading"
          ? headingSection(children, index)
          : [standalone(child, parent)]
      }
      const inner = find(child)
      if (inner !== null) return inner
    }
    return null
  }
  const found = find(doc)
  return found === null ? null : { type: "doc", content: found }
}
