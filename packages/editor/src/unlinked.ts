/**
 * Unlinked mentions: plain text in a doc that names another doc (its title or an alias) without
 * linking it, and turning one such occurrence into a `wikilink`.
 *
 * A match is case-insensitive and whole-word (no letter, digit or `_` right before or after it),
 * inside one text node of a textblock. Code (marks and blocks), math and text that is already a
 * link are never matched, and neither are atoms (wikilinks, mentions, tags).
 */
import { childrenOf, type JsonNode } from "./json.ts"

/** One place a phrase occurs as plain text. */
export interface UnlinkedOccurrence {
  /** The phrase as written in the doc (the doc's casing). */
  readonly text: string
  /** The surrounding text, cut to about `SNIPPET_RADIUS` characters on each side. */
  readonly snippet: string
}

/** The doc an occurrence is turned into a link to. */
export interface MentionTarget {
  readonly targetId: string
  readonly title: string
}

const SNIPPET_RADIUS = 60

/** Blocks whose text is never prose. */
const SKIPPED_BLOCKS = new Set(["codeBlock", "mathBlock"])
/** Marks under which text is code or already a link. */
const SKIPPED_MARKS = new Set(["code", "link"])

const WORD = /[\p{L}\p{N}_]/u

const isWordAt = (text: string, index: number) => {
  const char = text.codePointAt(index)
  return char !== undefined && WORD.test(String.fromCodePoint(char))
}

/** The char just before `index`, one code point, so astral letters count as letters. */
const isWordBefore = (text: string, index: number) => {
  if (index <= 0) return false
  const low = text.charCodeAt(index - 1)
  const start = low >= 0xdc00 && low <= 0xdfff && index >= 2 ? index - 2 : index - 1
  return isWordAt(text, start)
}

/**
 * The first whole-word, case-insensitive match of one of `phrases` in `text` at or after `from`:
 * its index and the phrase that matched. Longer phrases win at the same index.
 */
const matchIn = (
  text: string,
  phrases: ReadonlyArray<string>,
): { readonly index: number; readonly length: number } | null => {
  const lower = text.toLocaleLowerCase()
  let best: { index: number; length: number } | null = null
  for (const phrase of phrases) {
    const needle = phrase.toLocaleLowerCase()
    if (needle.length === 0) continue
    let at = lower.indexOf(needle)
    while (at !== -1) {
      // Lowercasing can change lengths (rare); only accept matches that map back one to one.
      const sameLength = lower.length === text.length
      if (
        sameLength &&
        !isWordBefore(text, at) &&
        !isWordAt(text, at + needle.length) &&
        (best === null || at < best.index || (at === best.index && needle.length > best.length))
      ) {
        best = { index: at, length: needle.length }
        break
      }
      at = lower.indexOf(needle, at + 1)
    }
  }
  return best
}

const isPlainText = (node: JsonNode) =>
  node.type === "text" &&
  typeof node.text === "string" &&
  !(node.marks ?? []).some((mark) => SKIPPED_MARKS.has(mark.type))

/** The text of a textblock's direct children, atoms as their visible text, for snippets. */
const blockText = (block: JsonNode) =>
  childrenOf(block)
    .map((child) => {
      if (typeof child.text === "string") return child.text
      const alias = child.attrs?.["alias"]
      const title = child.attrs?.["title"] ?? child.attrs?.["label"]
      if (typeof alias === "string") return alias
      return typeof title === "string" ? title : ""
    })
    .join("")

const snippetAround = (text: string, index: number, length: number) => {
  const start = Math.max(0, index - SNIPPET_RADIUS)
  const end = Math.min(text.length, index + length + SNIPPET_RADIUS)
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`
}

/** Textblocks hold inline content; walks every one outside skipped blocks, in document order. */
const forEachTextblock = (node: JsonNode, visit: (block: JsonNode) => boolean): boolean => {
  if (node.type !== undefined && SKIPPED_BLOCKS.has(node.type)) return false
  const children = childrenOf(node)
  if (children.some((child) => child.type === "text")) return visit(node)
  for (const child of children) if (forEachTextblock(child, visit)) return true
  return false
}

/** Every plain-text occurrence of `phrases` in `doc`, in document order, at most `limit`. */
export const findUnlinked = (
  doc: JsonNode,
  phrases: ReadonlyArray<string>,
  limit = 20,
): ReadonlyArray<UnlinkedOccurrence> => {
  const found: UnlinkedOccurrence[] = []
  forEachTextblock(doc, (block) => {
    const whole = blockText(block)
    let offset = 0
    for (const child of childrenOf(block)) {
      const text = typeof child.text === "string" ? child.text : null
      const length = text?.length ?? blockText({ content: [child] }).length
      if (text !== null && isPlainText(child)) {
        let from = 0
        while (from < text.length) {
          const match = matchIn(text.slice(from), phrases)
          if (match === null) break
          const index = from + match.index
          found.push({
            text: text.slice(index, index + match.length),
            snippet: snippetAround(whole, offset + index, match.length),
          })
          if (found.length >= limit) return true
          from = index + match.length
        }
      }
      offset += length
    }
    return false
  })
  return found
}

/**
 * `doc` with the first plain-text occurrence of `phrases` replaced by a wikilink to `target`,
 * or `null` when there is none. The link keeps the text as written: when it differs from the
 * title, it becomes the link's alias.
 */
export const linkFirstUnlinked = (
  doc: JsonNode,
  phrases: ReadonlyArray<string>,
  target: MentionTarget,
): JsonNode | null => {
  let done = false
  const rewrite = (node: JsonNode): JsonNode => {
    if (done || (node.type !== undefined && SKIPPED_BLOCKS.has(node.type))) return node
    const children = childrenOf(node)
    if (children.length === 0) return node
    const out: JsonNode[] = []
    let changed = false
    for (const child of children) {
      if (!done && child.type === "text" && isPlainText(child)) {
        const text = child.text ?? ""
        const match = matchIn(text, phrases)
        if (match !== null) {
          const written = text.slice(match.index, match.index + match.length)
          const before = text.slice(0, match.index)
          const after = text.slice(match.index + match.length)
          if (before !== "") out.push({ ...child, text: before })
          out.push({
            type: "wikilink",
            attrs: {
              targetType: "doc",
              targetId: target.targetId,
              anchor: null,
              alias: written === target.title ? null : written,
              title: target.title,
            },
          })
          if (after !== "") out.push({ ...child, text: after })
          done = true
          changed = true
          continue
        }
      }
      const next = done ? child : rewrite(child)
      if (next !== child) changed = true
      out.push(next)
    }
    return changed ? { ...node, content: out } : node
  }
  const result = rewrite(doc)
  return done ? result : null
}
