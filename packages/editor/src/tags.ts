/**
 * `#tags` in rich text: the paths a doc body or task description carries, and removing tags from
 * it (a tag removed from a task's tag field leaves its description as text).
 */
import { type JsonNode, childrenOf, isJsonNode, stringAttr } from "./json.ts"
import { parseFrontMatter } from "./frontmatter.ts"
import { isTagPath } from "./sanitize.ts"

/** Every distinct valid tag path in the document, in document order. */
export const extractTags = (json: unknown): string[] => {
  if (!isJsonNode(json)) return []
  const found = new Set<string>()
  const walk = (node: JsonNode): void => {
    if (node.type === "tag") {
      const path = stringAttr(node, "path")
      if (isTagPath(path)) found.add(path)
      return
    }
    for (const child of childrenOf(node)) walk(child)
  }
  walk(json)
  return [...found]
}

/**
 * The document with every tag node whose path `remove` holds replaced by its text (`#path`), so the
 * sentence still reads but no longer tags. Returns the same object when nothing changed.
 */
export const unlinkTags = (json: JsonNode, remove: ReadonlySet<string>): JsonNode => {
  if (remove.size === 0) return json
  const map = (node: JsonNode): JsonNode => {
    if (node.type === "tag") {
      const path = stringAttr(node, "path")
      if (!remove.has(path)) return node
      return { type: "text", text: `#${path}`, ...(node.marks ? { marks: node.marks } : {}) }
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

/**
 * The tag paths named by a Markdown file's front matter `tags` (`tags: [a, b/c]`, a block list, or
 * Obsidian's `tags: a b/c` / `tags: a, b`), each without its `#` and lowercased. Values that are no
 * valid tag path are dropped.
 */
export const frontMatterTags = (markdown: string): string[] => {
  const value = parseFrontMatter(markdown).data.tags
  const raw =
    typeof value === "string"
      ? value.split(/[\s,]+/)
      : Array.isArray(value)
        ? value.map((item) => String(item))
        : []
  const paths = raw.map((item) => item.trim().replace(/^#/, "").toLowerCase())
  return [...new Set(paths.filter((path) => isTagPath(path)))]
}
