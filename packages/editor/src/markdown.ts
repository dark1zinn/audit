/**
 * Markdown import and export for the editor's document model. Covers headings, paragraphs,
 * bullet, ordered and task lists (flat items), code blocks, quotes, callouts, dividers, images,
 * tables, and bold, italic and code marks. Other syntax is kept as plain text.
 *
 * Parsing takes time linear in the input: inline marks are found by a scanner rather than a
 * backtracking pattern, and quotes nest at most `MAX_QUOTE_DEPTH` levels (deeper `>` stays text).
 */
import { type JsonNode, attr, childrenOf, stringAttr } from "./json.ts"

const HEADING = /^(#{1,6})\s+(.*)$/
/** Tested against the line without trailing whitespace, so no two whitespace runs can overlap. */
const FENCE = /^```\s*([\w+-]*)$/
/** Matched against the line with its whitespace removed; the line must start with the mark. */
const RULE_MARKS = /^(?:\*{3,}|-{3,}|_{3,})$/
const IMAGE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/
const TASK = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/
const BULLET = /^\s*[-*+]\s+(.*)$/
const ORDERED = /^\s*(\d+)[.)]\s+(.*)$/
const QUOTE = /^>\s?(.*)$/
const CALLOUT = /^\[!(info|warning|success|danger)\]\s*$/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_RULE_CELL = /^:?-{3,}:?$/
/** Quotes nested deeper than this are kept as paragraph text. */
export const MAX_QUOTE_DEPTH = 16

/** A divider: three or more of one of `*`, `-`, `_`, with any whitespace between them. */
const isRule = (line: string): boolean =>
  !/^\s/.test(line) && RULE_MARKS.test(line.replaceAll(/\s+/g, ""))

/** A table's header rule: `---` cells, optionally aligned with `:`, between optional outer pipes. */
const isTableRule = (line: string): boolean => {
  let body = line.trim()
  if (body.startsWith("|")) body = body.slice(1)
  if (body.endsWith("|")) body = body.slice(0, -1)
  return body.split("|").every((cell) => TABLE_RULE_CELL.test(cell.trim()))
}

const text = (value: string, marks?: JsonNode["marks"]): JsonNode =>
  marks === undefined ? { type: "text", text: value } : { type: "text", text: value, marks }

/**
 * The next index of `char` at or after `from`, or `Infinity`. Remembers its last answer per
 * character, so the scanner's forward-moving lookups cost linear time in total.
 */
const nextFinder = (source: string) => {
  const cache = new Map<string, { from: number; at: number }>()
  return (char: string, from: number): number => {
    const hit = cache.get(char)
    if (hit !== undefined && hit.from <= from && hit.at >= from) return hit.at
    const found = source.indexOf(char, from)
    const at = found === -1 ? Infinity : found
    cache.set(char, { from, at })
    return at
  }
}

/**
 * Inline Markdown into text nodes with bold, italic and code marks. At each position the first
 * matching form wins, in this order: `` `code` ``, `**bold**`, `*italic*`, `_italic_`,
 * `[label](href)` (kept as its label). None of them spans a line break.
 */
export const parseInline = (source: string): JsonNode[] => {
  const nodes: JsonNode[] = []
  const next = nextFinder(source)
  /** Whether `source[from..to)` holds no line break. */
  const oneLine = (from: number, to: number) => next("\n", from) >= to

  /** End of the inline form starting at `i`, with the node it makes; `null` when none starts. */
  const formAt = (i: number): { end: number; node: JsonNode } | null => {
    const char = source[i]
    if (char === "`") {
      const close = next("`", i + 1)
      if (close > i + 1 && close !== Infinity && oneLine(i + 1, close)) {
        return { end: close + 1, node: text(source.slice(i + 1, close), [{ type: "code" }]) }
      }
      return null
    }
    if (char === "*") {
      if (source[i + 1] === "*") {
        const close = next("*", i + 2)
        if (close > i + 2 && source[close + 1] === "*" && oneLine(i + 2, close)) {
          return { end: close + 2, node: text(source.slice(i + 2, close), [{ type: "bold" }]) }
        }
      }
      return emphasis(i, "*")
    }
    if (char === "_") return emphasis(i, "_")
    if (char === "[") {
      const close = next("]", i + 1)
      if (close <= i + 1 || close === Infinity || source[close + 1] !== "(") return null
      if (!oneLine(i + 1, close)) return null
      const end = next(")", close + 2)
      if (end === Infinity || !oneLine(close + 2, end)) return null
      return { end: end + 1, node: text(source.slice(i + 1, close)) }
    }
    return null
  }

  const emphasis = (i: number, delimiter: "*" | "_") => {
    const first = source[i + 1]
    if (first === undefined || first === delimiter || /\s/.test(first)) return null
    const close = next(delimiter, i + 2)
    if (close === Infinity || !oneLine(i + 1, close)) return null
    return { end: close + 1, node: text(source.slice(i + 1, close), [{ type: "italic" }]) }
  }

  let last = 0
  let i = 0
  while (i < source.length) {
    const form = formAt(i)
    if (form === null) {
      i += 1
      continue
    }
    if (i > last) nodes.push(text(source.slice(last, i)))
    nodes.push(form.node)
    last = form.end
    i = form.end
  }
  if (last < source.length) nodes.push(text(source.slice(last)))
  return nodes
}

const paragraph = (source: string): JsonNode => {
  const content = parseInline(source)
  return content.length === 0 ? { type: "paragraph" } : { type: "paragraph", content }
}

const listItem = (source: string): JsonNode => ({
  type: "listItem",
  content: [paragraph(source)],
})

interface Cursor {
  readonly lines: string[]
  index: number
  /** Quote levels around these lines. */
  readonly depth: number
}

const isBlank = (line: string) => line.trim().length === 0

/** Parses one block starting at the cursor, advancing it past the block. */
const parseBlock = (cursor: Cursor): JsonNode | null => {
  const line = cursor.lines[cursor.index] ?? ""
  if (isBlank(line)) {
    cursor.index += 1
    return null
  }
  const fence = FENCE.exec(line.trimEnd())
  if (fence !== null) return parseCode(cursor, fence[1] ?? "")
  const heading = HEADING.exec(line)
  if (heading !== null) {
    cursor.index += 1
    const level = heading[1]!.length
    return { type: "heading", attrs: { level }, content: parseInline(heading[2]!) }
  }
  if (isRule(line)) {
    cursor.index += 1
    return { type: "horizontalRule" }
  }
  const image = IMAGE.exec(line.trim())
  if (image !== null) {
    cursor.index += 1
    return { type: "image", attrs: { src: image[2], alt: image[1] } }
  }
  if (cursor.depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) return parseQuote(cursor)
  if (TABLE_ROW.test(line) && isTableRule(cursor.lines[cursor.index + 1] ?? "")) {
    return parseTable(cursor)
  }
  if (TASK.test(line)) return parseList(cursor, "task")
  if (BULLET.test(line)) return parseList(cursor, "bullet")
  if (ORDERED.test(line)) return parseList(cursor, "ordered")
  return parseParagraph(cursor)
}

const parseCode = (cursor: Cursor, language: string): JsonNode => {
  const body: string[] = []
  cursor.index += 1
  while (cursor.index < cursor.lines.length && !/^```\s*$/.test(cursor.lines[cursor.index]!)) {
    body.push(cursor.lines[cursor.index]!)
    cursor.index += 1
  }
  cursor.index += 1
  const code = body.join("\n")
  return {
    type: "codeBlock",
    attrs: { language: language.length > 0 ? language : null },
    content: code.length > 0 ? [text(code)] : [],
  }
}

const parseQuote = (cursor: Cursor): JsonNode => {
  const inner: string[] = []
  while (cursor.index < cursor.lines.length && QUOTE.test(cursor.lines[cursor.index]!)) {
    inner.push(QUOTE.exec(cursor.lines[cursor.index]!)![1]!)
    cursor.index += 1
  }
  const depth = cursor.depth + 1
  const callout = CALLOUT.exec(inner[0] ?? "")
  if (callout !== null) {
    const body = parseBlocks(inner.slice(1), depth)
    return { type: "callout", attrs: { type: callout[1] }, content: body }
  }
  return { type: "blockquote", content: parseBlocks(inner, depth) }
}

const parseList = (cursor: Cursor, kind: "task" | "bullet" | "ordered"): JsonNode => {
  const items: JsonNode[] = []
  const pattern = kind === "task" ? TASK : kind === "bullet" ? BULLET : ORDERED
  let start: number | null = null
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index]!
    const match = pattern.exec(line)
    if (match === null) break
    if (kind === "ordered" && start === null) start = Number(match[1])
    cursor.index += 1
    if (kind === "task") {
      items.push({
        type: "taskItem",
        attrs: { checked: match[1] !== " " },
        content: [paragraph(match[2]!)],
      })
    } else {
      items.push(listItem(kind === "ordered" ? match[2]! : match[1]!))
    }
  }
  if (kind === "task") return { type: "taskList", content: items }
  if (kind === "bullet") return { type: "bulletList", content: items }
  return { type: "orderedList", attrs: { start: start ?? 1 }, content: items }
}

const splitRow = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll("\\|", "|"))

const tableRow = (cells: string[], header: boolean): JsonNode => ({
  type: "tableRow",
  content: cells.map((cell) => ({
    type: header ? "tableHeader" : "tableCell",
    content: [paragraph(cell)],
  })),
})

const parseTable = (cursor: Cursor): JsonNode => {
  const rows: JsonNode[] = [tableRow(splitRow(cursor.lines[cursor.index]!), true)]
  cursor.index += 2
  while (cursor.index < cursor.lines.length && TABLE_ROW.test(cursor.lines[cursor.index]!)) {
    rows.push(tableRow(splitRow(cursor.lines[cursor.index]!), false))
    cursor.index += 1
  }
  return { type: "table", content: rows }
}

const parseParagraph = (cursor: Cursor): JsonNode => {
  const parts: string[] = []
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index]!
    if (isBlank(line) || startsBlock(line, cursor.depth)) break
    parts.push(line.trim())
    cursor.index += 1
  }
  return paragraph(parts.join(" "))
}

/** Whether the line ends a paragraph: it opens a block `parseBlock` would parse. */
const startsBlock = (line: string, depth: number): boolean =>
  FENCE.test(line.trimEnd()) ||
  HEADING.test(line) ||
  isRule(line) ||
  (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) ||
  BULLET.test(line) ||
  ORDERED.test(line)

const parseBlocks = (lines: string[], depth: number): JsonNode[] => {
  const cursor: Cursor = { lines, index: 0, depth }
  const blocks: JsonNode[] = []
  while (cursor.index < lines.length) {
    const block = parseBlock(cursor)
    if (block !== null) blocks.push(block)
  }
  return blocks
}

/** Tiptap JSON from Markdown. An empty input gives a document with one empty paragraph. */
export const markdownToJson = (markdown: string): JsonNode => {
  const blocks = parseBlocks(markdown.replaceAll("\r\n", "\n").split("\n"), 0)
  return { type: "doc", content: blocks.length > 0 ? blocks : [{ type: "paragraph" }] }
}

const mark = (value: string, marks: ReadonlyArray<{ readonly type: string }>): string => {
  let out = value
  for (const { type } of marks) {
    if (type === "code") out = `\`${out}\``
    else if (type === "bold") out = `**${out}**`
    else if (type === "italic") out = `*${out}*`
  }
  return out
}

const inlineOf = (node: JsonNode): string =>
  childrenOf(node)
    .map((child) => {
      if (child.type === "hardBreak") return "  \n"
      if (child.type === "mention") return `@${stringAttr(child, "label", stringAttr(child, "id"))}`
      if (child.type === "taskEmbed") return `[task:${stringAttr(child, "taskId")}]`
      if (child.type === "fileAttachment") {
        return `[${stringAttr(child, "name")}](/files/${stringAttr(child, "fileId")})`
      }
      return mark(child.text ?? "", child.marks ?? [])
    })
    .join("")

const indent = (lines: string[], prefix: string): string[] =>
  lines.map((line) => (line.length > 0 ? `${prefix}${line}` : line))

/** The lines of a block node. */
const blockLines = (node: JsonNode): string[] => {
  switch (node.type) {
    case "paragraph":
      return [inlineOf(node)]
    case "heading":
      return [`${"#".repeat(Number(attr(node, "level") ?? 1))} ${inlineOf(node)}`]
    case "horizontalRule":
      return ["---"]
    case "image":
      return [`![${stringAttr(node, "alt")}](${stringAttr(node, "src")})`]
    case "taskEmbed":
      return [`[task:${stringAttr(node, "taskId")}]`]
    case "fileAttachment":
      return [`[${stringAttr(node, "name")}](/files/${stringAttr(node, "fileId")})`]
    case "codeBlock":
      return [
        `\`\`\`${stringAttr(node, "language")}`,
        ...childrenOf(node).map((child) => child.text ?? ""),
        "```",
      ]
    case "blockquote":
      return indent(joinBlocks(childrenOf(node)), "> ")
    case "callout":
      return [
        `> [!${stringAttr(node, "type", "info")}]`,
        ...indent(joinBlocks(childrenOf(node)), "> "),
      ]
    case "bulletList":
      return listLines(node, () => "- ")
    case "taskList":
      return listLines(node, (item) => (attr(item, "checked") === true ? "- [x] " : "- [ ] "))
    case "orderedList": {
      const start = Number(attr(node, "start") ?? 1)
      return listLines(node, (_item, index) => `${start + index}. `)
    }
    case "table":
      return tableLines(node)
    default:
      return childrenOf(node).length > 0 ? joinBlocks(childrenOf(node)) : []
  }
}

const listLines = (node: JsonNode, marker: (item: JsonNode, index: number) => string): string[] =>
  childrenOf(node).flatMap((item, index) => {
    const prefix = marker(item, index)
    const body = joinBlocks(childrenOf(item))
    if (body.length === 0) return [prefix.trimEnd()]
    const pad = " ".repeat(prefix.length)
    return [`${prefix}${body[0]}`, ...indent(body.slice(1), pad)]
  })

const tableLines = (node: JsonNode): string[] => {
  const rows = childrenOf(node).map((row) =>
    childrenOf(row).map((cell) => joinBlocks(childrenOf(cell)).join(" ").replaceAll("|", "\\|")),
  )
  const first = rows[0] ?? []
  if (first.length === 0) return []
  const rule = `| ${first.map(() => "---").join(" | ")} |`
  return [
    `| ${first.join(" | ")} |`,
    rule,
    ...rows.slice(1).map((cells) => `| ${cells.join(" | ")} |`),
  ]
}

/** Lines of a sequence of blocks, with a blank line between them. */
const joinBlocks = (nodes: ReadonlyArray<JsonNode>): string[] => {
  const out: string[] = []
  nodes.forEach((node, index) => {
    if (index > 0) out.push("")
    out.push(...blockLines(node))
  })
  return out
}

/** Markdown from Tiptap JSON. */
export const jsonToMarkdown = (json: JsonNode): string => {
  const lines = joinBlocks(childrenOf(json))
  return `${lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`
}
