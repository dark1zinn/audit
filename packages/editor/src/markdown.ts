/**
 * Markdown import and export for the editor's document model, in the dialect specified in
 * `docs/user/markdown.md`: GFM plus Obsidian syntax plus lossless `<!--audit:…-->`
 * comments. `jsonToMarkdown(doc, { mode: "lossless" })` followed by `markdownToJson` gives the
 * same document back; `portable` output is what Obsidian and other tools read.
 *
 * Parsing takes time linear in the input: every line is looked at a bounded number of times per
 * container level, containers nest at most `MAX_NESTING` levels (deeper markers stay text), and
 * inline parsing is linear (`markdown-inline.ts`).
 */
import { parseFrontMatter } from "./frontmatter.ts"
import { type JsonNode, attr, childrenOf, isJsonNode, stringAttr } from "./json.ts"
import {
  BOUNDARY,
  type InlineWriter,
  auditComment,
  escapeRaw,
  parseInline,
  isEscaped,
  parseTarget,
  unescapeRaw,
  writeInline,
  writeTarget,
} from "./markdown-inline.ts"
import { BLOCK_ID, FOOTNOTE_ID } from "./sanitize.ts"

/** Quotes, callouts, list items and footnotes nest at most this deep; deeper markers stay text. */
export const MAX_NESTING = 16

export type MarkdownMode = "portable" | "lossless"

export interface MarkdownImportOptions {
  /** Parse a leading YAML front matter block as body text instead of skipping it. */
  readonly keepFrontMatter?: boolean
}

export interface LinkTarget {
  readonly targetType: string
  readonly targetId: string | null
}

export interface MarkdownExportOptions {
  /** `portable` (default) for Obsidian and other tools; `lossless` keeps every id. */
  readonly mode?: MarkdownMode
  /** The current title of a linked entity; portable export writes it instead of the stored one. */
  readonly resolveTitle?: (target: LinkTarget) => string | null | undefined
  /** The text of a heading anchor; links show it instead of the heading id. */
  readonly resolveAnchor?: (
    target: LinkTarget & { readonly anchor: string },
  ) => string | null | undefined
  /** Block ids portable export writes as `^id` (the ones something links to). Lossless writes all. */
  readonly blockIds?: ReadonlySet<string>
  /** The exported doc's id: portable links into it are written as same-note links, `[[#…]]`. */
  readonly docId?: string
}

// ---------------------------------------------------------------------------------------------
// Parsing

const HEADING = /^ {0,3}(#{1,6})(?=[ \t]|$)/
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
/** Matched against the line with its whitespace removed; the line must start with the mark. */
const RULE_MARKS = /^(?:\*{3,}|-{3,}|_{3,})$/
const QUOTE = /^ {0,3}>/
const LIST_MARKER = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))(?=[ \t]|$)/
const CHECKBOX = /^\[([ xX])\](?=[ \t]|$)/
const CALLOUT = /^\[!([^\]\s]+)\]([+-]?)(?:[ \t]+(.*))?$/
const CALLOUT_TYPE = /^[a-z][a-z0-9-]{0,31}$/
const FOOTNOTE_DEF = /^\[\^([^\]\s]{1,64})\]:(?:[ \t]+(.*))?$/
const TABLE_RULE_CELL = /^:?-+:?$/
const ID_LINE = /^\^([A-Za-z0-9-]{1,64})$/
const IMAGE_LINE = /^!\[((?:[^\]\\]|\\.)*)\]\((\S+?)(?: "((?:[^"\\]|\\.)*)")?\)$/
const TASK_EMBED = /^\[task:([0-9a-fA-F-]{36})\]$/
const FILE_LINE =
  /^\[((?:[^\]\\]|\\.)*)\]\(\/files\/([0-9a-fA-F-]{36})\)(?:<!--audit:file:(\d{1,15})-->)?$/
const EXPLICIT_ID = /<!--audit:\^([A-Za-z0-9-]{1,64})-->$/
const TABLE_COMMENT = "<!--audit:table:"
const EMPTY_PARAGRAPH = "<p></p>"
const ID_LINE_TYPES: ReadonlyArray<string> = [
  "blockquote",
  "callout",
  "codeBlock",
  "table",
  "mathBlock",
]

const isBlank = (line: string) => line.trim().length === 0

/** A divider: three or more of one of `*`, `-`, `_`, with any whitespace between them. */
const isRule = (line: string): boolean =>
  !/^\s/.test(line) && RULE_MARKS.test(line.replaceAll(/\s+/g, ""))

/** A table's header rule: `---` cells, optionally aligned with `:`, between optional outer pipes. */
const isTableRule = (line: string): boolean => {
  let body = line.trim()
  if (!body.includes("|")) return false
  if (body.startsWith("|")) body = body.slice(1)
  if (body.endsWith("|")) body = body.slice(0, -1)
  return body.length > 0 && body.split("|").every((cell) => TABLE_RULE_CELL.test(cell.trim()))
}

/** Columns of leading whitespace, tabs stopping at multiples of 4. */
const indentOf = (line: string): number => {
  let columns = 0
  for (const char of line) {
    if (char === " ") columns += 1
    else if (char === "\t") columns += 4 - (columns % 4)
    else break
  }
  return columns
}

/** The line without its first `columns` columns of indentation; a straddling tab becomes spaces. */
const dedent = (line: string, columns: number): string => {
  let column = 0
  let index = 0
  while (column < columns && index < line.length) {
    const char = line[index]!
    if (char === " ") column += 1
    else if (char === "\t") {
      const width = 4 - (column % 4)
      if (column + width > columns)
        return " ".repeat(column + width - columns) + line.slice(index + 1)
      column += width
    } else break
    index += 1
  }
  return line.slice(index)
}

/** The trailing ` ^id` of a line; at the very start only where `atStart` allows it. */
const splitSuffix = (line: string, atStart: boolean): { content: string; id: string | null } => {
  const trimmed = line.trimEnd()
  const caret = trimmed.lastIndexOf("^")
  const id = trimmed.slice(caret + 1)
  if (caret === -1 || !BLOCK_ID.test(id)) return { content: line, id: null }
  if (caret === 0) return atStart ? { content: "", id } : { content: line, id: null }
  if (!/[ \t]/.test(trimmed[caret - 1]!)) return { content: line, id: null }
  return { content: trimmed.slice(0, caret).trimEnd(), id }
}

const withAttrs = (node: JsonNode, attrs: Record<string, unknown>): JsonNode => {
  const kept = Object.fromEntries(Object.entries(attrs).filter(([, value]) => value !== undefined))
  return Object.keys(kept).length > 0 ? { ...node, attrs: { ...node.attrs, ...kept } } : node
}

/** A paragraph's ids as written: ` ^id` at its end, and `<!--audit:^id-->` before that. */
interface ParagraphIds {
  readonly suffix: string | null
  readonly explicit: string | null
}

interface Context {
  /** Footnote definitions found at the top level, in order; `null` inside containers. */
  readonly footnotes: JsonNode[] | null
  /** Ids written on paragraphs, so a list item can claim its first paragraph's ` ^id`. */
  readonly paragraphIds: WeakMap<JsonNode, ParagraphIds>
}

interface Cursor {
  readonly lines: string[]
  index: number
  /** Containers around these lines. */
  readonly level: number
  readonly context: Context
}

const paragraphNode = (source: string, ids: ParagraphIds, context: Context): JsonNode => {
  const content = source === EMPTY_PARAGRAPH ? [] : parseInline(source)
  const id = ids.explicit ?? ids.suffix
  const node: JsonNode = {
    type: "paragraph",
    ...(id === null ? {} : { attrs: { id } }),
    ...(content.length > 0 ? { content } : {}),
  }
  context.paragraphIds.set(node, ids)
  return node
}

/** Parses one block starting at the cursor, advancing it past the block. */
const parseBlock = (cursor: Cursor): JsonNode | null => {
  const line = cursor.lines[cursor.index]!
  if (isBlank(line)) {
    cursor.index += 1
    return null
  }
  const trimmed = line.trim()
  const fence = FENCE.exec(line.trimEnd())
  if (fence !== null && !(fence[1]!.startsWith("`") && fence[2]!.includes("`"))) {
    return parseCode(cursor, fence[1]!, fence[2]!.trim().split(/\s/)[0] ?? "")
  }
  if (
    trimmed === "$$" ||
    (trimmed.length > 4 && trimmed.startsWith("$$") && trimmed.endsWith("$$"))
  ) {
    return parseMath(cursor, trimmed)
  }
  if (HEADING.test(line)) return parseHeading(cursor)
  if (isRule(line)) {
    cursor.index += 1
    return { type: "horizontalRule" }
  }
  const single = parseSingleLine(trimmed, cursor)
  if (single !== null) {
    cursor.index += 1
    return single
  }
  if (trimmed.startsWith(TABLE_COMMENT) && trimmed.endsWith("-->"))
    return parseTableComment(cursor, trimmed)
  if (cursor.context.footnotes !== null && cursor.level < MAX_NESTING) {
    const definition = FOOTNOTE_DEF.exec(trimmed)
    if (definition !== null && FOOTNOTE_ID.test(definition[1]!)) {
      cursor.context.footnotes.push(parseFootnote(cursor, definition[1]!, definition[2] ?? ""))
      return null
    }
  }
  if (cursor.level < MAX_NESTING && QUOTE.test(line)) return parseQuote(cursor)
  if (trimmed.includes("|") && isTableRule(cursor.lines[cursor.index + 1] ?? ""))
    return parseTable(cursor)
  if (cursor.level < MAX_NESTING && LIST_MARKER.test(line)) return parseList(cursor)
  return parseParagraph(cursor)
}

/** Blocks written on one line of their own: images, embeds, task embeds, attachments. */
const parseSingleLine = (line: string, cursor: Cursor): JsonNode | null => {
  if (line.startsWith("![[")) return parseEmbed(line)
  const image = IMAGE_LINE.exec(line)
  if (image !== null) {
    let alt = image[1]!
    let width: number | undefined
    let height: number | undefined
    // `|W` or `|WxH` after the last unescaped `|` is Obsidian's image size.
    let bar = -1
    for (let at = 0; at < alt.length; at++) {
      if (alt[at] === "\\") at += 1
      else if (alt[at] === "|") bar = at
    }
    const size = bar === -1 ? null : /^(\d*)(?:x(\d+))?$/.exec(alt.slice(bar + 1))
    if (size !== null && (size[1] !== "" || size[2] !== undefined)) {
      alt = alt.slice(0, bar)
      if (size[1] !== "") width = Number(size[1])
      if (size[2] !== undefined) height = Number(size[2])
    }
    const text = unescapeRaw(alt)
    return {
      type: "image",
      attrs: {
        src: unescapeRaw(image[2]!),
        alt: text.length > 0 ? text : null,
        ...(image[3] === undefined ? {} : { title: unescapeRaw(image[3]) }),
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
      },
    }
  }
  const task = TASK_EMBED.exec(line)
  if (task !== null) return { type: "taskEmbed", attrs: { taskId: task[1] } }
  const file = FILE_LINE.exec(line)
  if (file !== null) {
    return {
      type: "fileAttachment",
      attrs: { fileId: file[2], name: unescapeRaw(file[1]!), size: Number(file[3] ?? 0) },
    }
  }
  if (line.startsWith(EMPTY_PARAGRAPH)) {
    const { content, id } = splitSuffix(line, false)
    if (content === EMPTY_PARAGRAPH)
      return paragraphNode(EMPTY_PARAGRAPH, { suffix: id, explicit: null }, cursor.context)
  }
  return null
}

const parseEmbed = (line: string): JsonNode | null => {
  const { content, id } = splitSuffix(line, false)
  let close = content.indexOf("]]", 3)
  while (close !== -1 && isEscaped(content, close)) close = content.indexOf("]]", close + 1)
  if (close === -1) return null
  while (content[close + 2] === "]") close += 1
  const comment = auditComment(content, close + 2)
  if ((comment?.end ?? close + 2) !== content.length) return null
  const target = parseTarget(content.slice(3, close), comment?.payload ?? null)
  if (target === null) return null
  const { alias: _alias, ...attrs } = target
  return { type: "embed", attrs: { ...(id === null ? {} : { id }), ...attrs } }
}

const parseHeading = (cursor: Cursor): JsonNode => {
  const line = cursor.lines[cursor.index]!
  cursor.index += 1
  const match = HEADING.exec(line)!
  const level = match[1]!.length
  const { content: rest, id } = splitSuffix(line.slice(match[0].length).trim(), true)
  // An optional closing sequence of `#`s after a space.
  const text = rest === "" || /^#+$/.test(rest) ? "" : rest.replace(/[ \t]+#+$/, "")
  const content = parseInline(text)
  return {
    type: "heading",
    attrs: { ...(id === null ? {} : { id }), level },
    ...(content.length > 0 ? { content } : {}),
  }
}

/** A standalone `^id` line after a block that cannot carry one inline. */
const takeIdLine = (cursor: Cursor, block: JsonNode): JsonNode | null => {
  if (!ID_LINE_TYPES.includes(block.type ?? "")) return null
  let at = cursor.index
  while (at < cursor.lines.length && isBlank(cursor.lines[at]!)) at += 1
  const match = ID_LINE.exec((cursor.lines[at] ?? "").trim())
  if (match === null || !isBlank(cursor.lines[at + 1] ?? "")) return null
  const existing = attr(block, "id")
  if (existing !== undefined && existing !== null && existing !== match[1]) return null
  cursor.index = at + 1
  return withAttrs(block, { id: match[1] })
}

const parseCode = (cursor: Cursor, fence: string, language: string): JsonNode => {
  const body: string[] = []
  const char = fence[0]!
  cursor.index += 1
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index]!
    const close = line.trim()
    if (
      indentOf(line) <= 3 &&
      close.length >= fence.length &&
      close.startsWith(fence) &&
      [...close].every((c) => c === char)
    ) {
      cursor.index += 1
      break
    }
    body.push(line)
    cursor.index += 1
  }
  const code = body.join("\n")
  return {
    type: "codeBlock",
    attrs: { language: language.length > 0 ? language : null },
    ...(code.length > 0 ? { content: [{ type: "text", text: code }] } : {}),
  }
}

const parseMath = (cursor: Cursor, first: string): JsonNode => {
  cursor.index += 1
  if (first !== "$$") return { type: "mathBlock", attrs: { latex: first.slice(2, -2) } }
  const body: string[] = []
  while (cursor.index < cursor.lines.length && cursor.lines[cursor.index]!.trim() !== "$$") {
    body.push(cursor.lines[cursor.index]!)
    cursor.index += 1
  }
  cursor.index += 1
  return { type: "mathBlock", attrs: { latex: body.join("\n") } }
}

/** Container content: at least one block, as the schema requires. */
const atLeastOne = (blocks: JsonNode[]): JsonNode[] =>
  blocks.length > 0 ? blocks : [{ type: "paragraph" }]

const parseQuote = (cursor: Cursor): JsonNode => {
  const inner: string[] = []
  while (cursor.index < cursor.lines.length && QUOTE.test(cursor.lines[cursor.index]!)) {
    const line = cursor.lines[cursor.index]!
    const after = line.slice(line.indexOf(">") + 1)
    inner.push(after.startsWith(" ") ? after.slice(1) : after)
    cursor.index += 1
  }
  const level = cursor.level + 1
  const callout = CALLOUT.exec((inner[0] ?? "").trimEnd())
  const type = callout?.[1]!.toLowerCase()
  if (callout !== null && type !== undefined && CALLOUT_TYPE.test(type)) {
    const title = (callout[3] ?? "").trim()
    return {
      type: "callout",
      attrs: {
        type,
        ...(title.length > 0 ? { title } : {}),
        ...(callout[2] !== "" ? { foldable: true } : {}),
        ...(callout[2] === "-" ? { folded: true } : {}),
      },
      content: atLeastOne(parseBlocks(inner.slice(1), level, cursor.context, false)),
    }
  }
  return {
    type: "blockquote",
    content: atLeastOne(parseBlocks(inner, level, cursor.context, false)),
  }
}

interface Marker {
  readonly kind: "bullet" | "task" | "ordered"
  /** `-`, `*`, `+`, or the ordered delimiter `.` / `)`. */
  readonly char: string
  readonly number: number
  /** Column where item content starts; continuation lines are indented at least this far. */
  readonly column: number
  readonly content: string
  readonly checked: boolean
}

const listMarker = (line: string): Marker | null => {
  const match = LIST_MARKER.exec(line)
  if (match === null) return null
  const indent = indentOf(match[1]!)
  const markerWidth = match[0].length - match[1]!.length
  const rest = line.slice(match[0].length)
  const spaces = indentOf(rest)
  const gap = rest.trim().length === 0 ? 1 : spaces >= 5 ? 1 : Math.max(spaces, 1)
  const column = indent + markerWidth + gap
  let content = rest.trim().length === 0 ? "" : dedent(rest, gap)
  if (match[2] !== undefined) {
    const box = CHECKBOX.exec(content)
    if (box !== null) {
      content = content.slice(box[0].length).trimStart()
      return { kind: "task", char: match[2], number: 0, column, content, checked: box[1] !== " " }
    }
    return { kind: "bullet", char: match[2], number: 0, column, content, checked: false }
  }
  return {
    kind: "ordered",
    char: match[4]!,
    number: Number(match[3]),
    column,
    content,
    checked: false,
  }
}

const parseList = (cursor: Cursor): JsonNode => {
  const first = listMarker(cursor.lines[cursor.index]!)!
  const items: JsonNode[] = []
  for (;;) {
    const line = cursor.lines[cursor.index]
    const marker = line === undefined || isRule(line) ? null : listMarker(line)
    if (marker === null || marker.kind !== first.kind || marker.char !== first.char) break
    cursor.index += 1
    const lines = [marker.content]
    let end = cursor.index
    while (end < cursor.lines.length) {
      const next = cursor.lines[end]!
      if (!isBlank(next) && indentOf(next) < marker.column) break
      end += 1
    }
    // Blank lines after the item's last content belong between items, not to the item.
    while (end > cursor.index && isBlank(cursor.lines[end - 1]!)) end -= 1
    for (let at = cursor.index; at < end; at++) lines.push(dedent(cursor.lines[at]!, marker.column))
    cursor.index = end
    items.push(listItem(lines, marker, cursor))
    let next = cursor.index
    while (next < cursor.lines.length && isBlank(cursor.lines[next]!)) next += 1
    const following = cursor.lines[next]
    const again = following === undefined || isRule(following) ? null : listMarker(following)
    if (again === null || again.kind !== first.kind || again.char !== first.char) break
    cursor.index = next
  }
  if (first.kind === "task") return { type: "taskList", content: items }
  if (first.kind === "bullet") return { type: "bulletList", content: items }
  return { type: "orderedList", attrs: { start: first.number }, content: items }
}

const listItem = (lines: string[], marker: Marker, cursor: Cursor): JsonNode => {
  // `- ^id`: an item holding only an empty paragraph, with an id.
  const bare = ID_LINE.exec(lines[0]!.trim())
  if (bare !== null) lines[0] = ""
  const blocks = parseBlocks(lines, cursor.level + 1, cursor.context, false)
  // The schema wants a paragraph first; its ` ^id` is the item's, `<!--audit:^id-->` its own.
  let itemId: string | null = bare?.[1] ?? null
  const head = blocks[0]
  if (bare === null && head?.type === "paragraph") {
    const ids = cursor.context.paragraphIds.get(head)
    if (ids !== undefined) {
      itemId = ids.suffix
      const { attrs: _attrs, ...rest } = head
      blocks[0] = ids.explicit === null ? rest : { ...rest, attrs: { id: ids.explicit } }
    }
  } else if (head?.type !== "paragraph" || bare !== null) blocks.unshift({ type: "paragraph" })
  const attrs: Record<string, unknown> = itemId === null ? {} : { id: itemId }
  if (marker.kind === "task") {
    return { type: "taskItem", attrs: { ...attrs, checked: marker.checked }, content: blocks }
  }
  return { type: "listItem", ...(itemId === null ? {} : { attrs }), content: blocks }
}

const parseFootnote = (cursor: Cursor, id: string, firstLine: string): JsonNode => {
  cursor.index += 1
  const lines = [firstLine]
  let end = cursor.index
  while (end < cursor.lines.length) {
    const next = cursor.lines[end]!
    if (!isBlank(next) && indentOf(next) < 4) break
    end += 1
  }
  while (end > cursor.index && isBlank(cursor.lines[end - 1]!)) end -= 1
  for (let at = cursor.index; at < end; at++) lines.push(dedent(cursor.lines[at]!, 4))
  cursor.index = end
  const content = atLeastOne(parseBlocks(lines, cursor.level + 1, cursor.context, false))
  return { type: "footnote", attrs: { id }, content }
}

const splitRow = (line: string): string[] => {
  let body = line.trim()
  if (body.startsWith("|")) body = body.slice(1)
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1)
  return body.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"))
}

const parseTable = (cursor: Cursor): JsonNode => {
  const header = splitRow(cursor.lines[cursor.index]!)
  const aligns = splitRow(cursor.lines[cursor.index + 1]!).map((cell) => {
    const left = cell.startsWith(":")
    const right = cell.endsWith(":")
    return left && right ? "center" : right ? "right" : left ? "left" : null
  })
  const row = (cells: string[], heading: boolean): JsonNode => ({
    type: "tableRow",
    content: header.map((_, index) => {
      const align = aligns[index] ?? null
      const content = parseInline(cells[index] ?? "")
      return {
        type: heading ? "tableHeader" : "tableCell",
        ...(align === null ? {} : { attrs: { align } }),
        content: [content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" }],
      }
    }),
  })
  const rows = [row(header, true)]
  cursor.index += 2
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index]!
    if (isBlank(line) || !line.includes("|")) break
    rows.push(row(splitRow(line), false))
    cursor.index += 1
  }
  return { type: "table", content: rows }
}

/** A table the GFM syntax cannot express, stored as JSON; the GFM table after it is a preview. */
const parseTableComment = (cursor: Cursor, line: string): JsonNode | null => {
  cursor.index += 1
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(TABLE_COMMENT.length, -3))
  } catch {
    return null
  }
  const next = cursor.lines[cursor.index] ?? ""
  if (next.includes("|") && isTableRule(cursor.lines[cursor.index + 1] ?? "")) parseTable(cursor)
  return isJsonNode(parsed) && parsed.type === "table" ? parsed : null
}

const parseParagraph = (cursor: Cursor): JsonNode => {
  const parts: string[] = []
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index]!
    if (isBlank(line) || (parts.length > 0 && startsBlock(line, cursor))) break
    parts.push(line.trimStart())
    cursor.index += 1
  }
  const last = parts.length - 1
  const { content, id: suffix } = splitSuffix(parts[last]!, false)
  let source = content.trimEnd()
  const explicit = EXPLICIT_ID.exec(source)
  if (explicit !== null) source = source.slice(0, explicit.index)
  parts[last] = source
  return paragraphNode(
    parts.join("\n"),
    { suffix, explicit: explicit?.[1] ?? null },
    cursor.context,
  )
}

/** Whether the line ends a paragraph: it opens a block `parseBlock` would parse. */
const startsBlock = (line: string, cursor: Cursor): boolean => {
  const trimmed = line.trim()
  return (
    FENCE.test(line.trimEnd()) ||
    trimmed === "$$" ||
    HEADING.test(line) ||
    isRule(line) ||
    (cursor.level < MAX_NESTING && (QUOTE.test(line) || LIST_MARKER.test(line))) ||
    (cursor.context.footnotes !== null && FOOTNOTE_DEF.test(trimmed))
  )
}

const parseBlocks = (
  lines: string[],
  level: number,
  context: Context,
  top: boolean,
): JsonNode[] => {
  const cursor: Cursor = {
    lines,
    index: 0,
    level,
    context: top ? context : { ...context, footnotes: null },
  }
  const blocks: JsonNode[] = []
  while (cursor.index < lines.length) {
    const previous = blocks[blocks.length - 1]
    if (previous !== undefined && !isBlank(lines[cursor.index]!)) {
      const withId = takeIdLine(cursor, previous)
      if (withId !== null) {
        blocks[blocks.length - 1] = withId
        continue
      }
    }
    const block = parseBlock(cursor)
    if (block !== null) blocks.push(block)
  }
  return blocks
}

/**
 * Tiptap JSON from Markdown. A leading YAML front matter block is skipped (it holds properties,
 * not body; read it with `parseFrontMatter`). An empty input gives one empty paragraph.
 */
export const markdownToJson = (markdown: string, options: MarkdownImportOptions = {}): JsonNode => {
  const normalised = markdown.replaceAll("\r\n", "\n")
  const body = options.keepFrontMatter === true ? normalised : parseFrontMatter(normalised).body
  const context: Context = { footnotes: [], paragraphIds: new WeakMap() }
  const blocks = parseBlocks(body.split("\n"), 0, context, true)
  const content = blocks.length > 0 ? blocks : [{ type: "paragraph" }]
  const footnotes = context.footnotes ?? []
  return {
    type: "doc",
    content:
      footnotes.length > 0 ? [...content, { type: "footnotes", content: footnotes }] : content,
  }
}

// ---------------------------------------------------------------------------------------------
// Writing

interface Writer extends InlineWriter {
  /** The block's id when this export writes it. */
  readonly idOf: (node: JsonNode) => string | null
}

const indent = (lines: ReadonlyArray<string>, prefix: string): string[] =>
  lines.map((line) => (line.length > 0 ? `${prefix}${line}` : line))

const isEmptyParagraph = (node: JsonNode | undefined, writer: Writer): boolean =>
  node?.type === "paragraph" && childrenOf(node).length === 0 && writer.idOf(node) === null

/** Escapes a line start that would otherwise open a block. */
const guardLine = (line: string): string => {
  if (HEADING.test(line) || /^[>+|-]/.test(line)) return `\\${line}`
  const ordered = /^(\d{1,9})([.)])(?=[ \t]|$)/.exec(line)
  if (ordered !== null) return `${ordered[1]}\\${line.slice(ordered[1]!.length)}`
  if (/^(?:`{3,}|~{3,})/.test(line) || isTableRule(line) || FILE_LINE.test(line))
    return `${BOUNDARY}${line}`
  return line
}

const withSuffix = (line: string, id: string | null): string =>
  id === null ? line : `${line}${line.length > 0 ? " " : ""}^${id}`

/**
 * A paragraph's lines. In a list item's first paragraph `ownerId` is the item's id, and an empty
 * paragraph is an empty marker line when it is all the item holds.
 */
const paragraphLines = (
  node: JsonNode,
  writer: Writer,
  item: { readonly ownerId: string | null; readonly alone: boolean } | null,
): string[] => {
  const id = writer.idOf(node)
  const children = childrenOf(node)
  let lines: string[]
  if (children.length === 0) lines = [item?.alone === true && id === null ? "" : EMPTY_PARAGRAPH]
  else lines = writeInline(children, writer).split("\n").map(guardLine)
  const last = lines.length - 1
  if (item === null) lines[last] = withSuffix(lines[last]!, id)
  else {
    if (id !== null) lines[last] = `${lines[last]}<!--audit:^${id}-->`
    lines[last] = withSuffix(lines[last]!, item.ownerId)
  }
  return lines
}

const codeLines = (node: JsonNode): string[] => {
  const code = childrenOf(node)
    .map((child) => child.text ?? "")
    .join("")
  let longest = 0
  for (const run of code.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  const fence = "`".repeat(Math.max(3, longest + 1))
  return [
    `${fence}${stringAttr(node, "language")}`,
    ...(code.length > 0 ? code.split("\n") : []),
    fence,
  ]
}

const imageLine = (node: JsonNode): string => {
  const width = attr(node, "width")
  const height = attr(node, "height")
  const size =
    typeof width === "number" || typeof height === "number"
      ? `|${typeof width === "number" ? width : ""}${typeof height === "number" ? `x${height}` : ""}`
      : ""
  const title = attr(node, "title")
  const titlePart =
    typeof title === "string" ? ` "${title.replaceAll(/[\\"]/g, (char) => `\\${char}`)}"` : ""
  const src = stringAttr(node, "src").replaceAll(/[\\()\s]/g, (char) => encodeURIComponent(char))
  return `![${escapeRaw(stringAttr(node, "alt"))}${size}](${src}${titlePart})`
}

/** Item lines: the first paragraph on the marker line, the rest indented under it. */
const listLines = (node: JsonNode, writer: Writer, char: string): string[] => {
  const start = Number(attr(node, "start") ?? 1)
  return childrenOf(node).flatMap((item, index) => {
    const marker =
      node.type === "orderedList"
        ? `${start + index}${char} `
        : node.type === "taskList"
          ? `${char} [${attr(item, "checked") === true ? "x" : " "}] `
          : `${char} `
    const pad = " ".repeat(node.type === "taskList" ? 2 : marker.length)
    const [head, ...rest] = childrenOf(item)
    const ownerId = writer.idOf(item)
    const headLines =
      head?.type === "paragraph"
        ? paragraphLines(head, writer, { ownerId, alone: rest.length === 0 })
        : [withSuffix("", ownerId)]
    const blocks = head?.type === "paragraph" ? rest : childrenOf(item)
    const restLines = joinBlocks(blocks, writer, false)
    const tight = blocks.length > 0 && (blocks[0]!.type ?? "").endsWith("List")
    const first = `${marker}${headLines[0]}`.trimEnd()
    return [
      first,
      ...indent(headLines.slice(1), pad),
      ...(blocks.length > 0 && !tight ? [""] : []),
      ...indent(restLines, pad),
    ]
  })
}

/** Whether a table is a plain GFM table: header row, single-paragraph cells, column alignment. */
const isGfmTable = (node: JsonNode, writer: Writer): boolean => {
  const rows = childrenOf(node)
  const width = childrenOf(rows[0] ?? {}).length
  if (width === 0) return false
  const aligns = childrenOf(rows[0]!).map((cell) => attr(cell, "align") ?? null)
  return rows.every((row, rowIndex) => {
    const cells = childrenOf(row)
    return (
      cells.length === width &&
      cells.every((cell, column) => {
        const content = childrenOf(cell)
        return (
          cell.type === (rowIndex === 0 ? "tableHeader" : "tableCell") &&
          (attr(cell, "colspan") ?? 1) === 1 &&
          (attr(cell, "rowspan") ?? 1) === 1 &&
          (attr(cell, "colwidth") ?? null) === null &&
          (attr(cell, "align") ?? null) === aligns[column] &&
          content.length === 1 &&
          content[0]!.type === "paragraph" &&
          writer.idOf(content[0]!) === null
        )
      })
    )
  })
}

const tableLines = (node: JsonNode, writer: Writer): string[] => {
  const cellWriter: Writer = { ...writer, singleLine: true }
  const cellText = (cell: JsonNode) =>
    childrenOf(cell)
      .map((block) => writeInline(childrenOf(block), cellWriter))
      .join("<br>")
      .replaceAll("|", "\\|")
  const rows = childrenOf(node).map((row) => childrenOf(row).map(cellText))
  const width = Math.max(1, ...rows.map((cells) => cells.length))
  const pad = (cells: string[]) => Array.from({ length: width }, (_, index) => cells[index] ?? "")
  const aligns = pad(
    childrenOf(childrenOf(node)[0] ?? {}).map((cell) => {
      const align = attr(cell, "align")
      return align === "center"
        ? ":---:"
        : align === "right"
          ? "---:"
          : align === "left"
            ? ":---"
            : "---"
    }),
  ).map((rule) => (rule === "" ? "---" : rule))
  const line = (cells: string[]) => `| ${pad(cells).join(" | ")} |`
  const lines = [line(rows[0] ?? []), `| ${aligns.join(" | ")} |`, ...rows.slice(1).map(line)]
  if (writer.lossless && !isGfmTable(node, writer)) {
    // `<` and `>` only occur inside JSON strings, so escaping them keeps `-->` out of the comment.
    const json = JSON.stringify(node).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
    return [`${TABLE_COMMENT}${json}-->`, ...lines]
  }
  return lines
}

/** The lines of a block node. `first` is the document's first block. */
const blockLines = (node: JsonNode, writer: Writer, first: boolean, listChar: string): string[] => {
  const id = writer.idOf(node)
  const idLine = (lines: string[]) => (id === null ? lines : [...lines, "", `^${id}`])
  switch (node.type) {
    case "paragraph":
      return paragraphLines(node, writer, null)
    case "heading": {
      let text = writeInline(childrenOf(node), { ...writer, singleLine: true })
      // A trailing run of `#` after a space would read as the optional closing sequence.
      text = text.replace(/(^|[ \t])(#+)$/, "$1\\$2")
      const level = Number(attr(node, "level") ?? 1)
      return [withSuffix(`${"#".repeat(level)}${text.length > 0 ? ` ${text}` : ""}`, id)]
    }
    case "horizontalRule":
      // `---` first in a file would open YAML front matter.
      return [first ? "***" : "---"]
    case "image":
      return [imageLine(node)]
    case "taskEmbed":
      return [`[task:${stringAttr(node, "taskId")}]`]
    case "fileAttachment": {
      const size = Number(attr(node, "size") ?? 0)
      const comment = writer.lossless ? `<!--audit:file:${Number.isFinite(size) ? size : 0}-->` : ""
      return [
        `[${escapeRaw(stringAttr(node, "name"))}](/files/${stringAttr(node, "fileId")})${comment}`,
      ]
    }
    case "codeBlock":
      return idLine(codeLines(node))
    case "mathBlock": {
      const latex = stringAttr(node, "latex")
      return idLine(["$$", ...(latex.length > 0 ? latex.split("\n") : []), "$$"])
    }
    case "embed":
      return [withSuffix(`!${writeTarget(node, writer, false)}`, id)]
    case "blockquote":
    case "callout": {
      const children = childrenOf(node)
      const body =
        children.length === 1 && isEmptyParagraph(children[0], writer)
          ? []
          : joinBlocks(children, writer, false)
      const quoted = body.map((line) => (line.length > 0 ? `> ${line}` : ">"))
      // A quote holding one empty paragraph is a lone `>`.
      if (node.type === "blockquote") return idLine(quoted.length > 0 ? quoted : [">"])
      const foldable = attr(node, "foldable") === true
      const fold = foldable ? (attr(node, "folded") === true ? "-" : "+") : ""
      const title = attr(node, "title")
      const titlePart = typeof title === "string" && title.length > 0 ? ` ${title}` : ""
      return idLine([`> [!${stringAttr(node, "type", "info")}]${fold}${titlePart}`, ...quoted])
    }
    case "bulletList":
    case "taskList":
    case "orderedList":
      return listLines(node, writer, listChar)
    case "table":
      return idLine(tableLines(node, writer))
    case "footnotes":
      return joinBlocks(childrenOf(node), writer, false)
    case "footnote": {
      const children = childrenOf(node)
      const body =
        children.length === 1 && isEmptyParagraph(children[0], writer)
          ? []
          : joinBlocks(children, writer, false)
      const label = `[^${stringAttr(node, "id")}]:`
      return body.length === 0 ? [label] : [`${label} ${body[0]}`, ...indent(body.slice(1), "    ")]
    }
    default:
      return childrenOf(node).length > 0 ? joinBlocks(childrenOf(node), writer, false) : []
  }
}

const LIST_CHARS: Readonly<Record<string, readonly [string, string]>> = {
  bulletList: ["-", "*"],
  taskList: ["-", "*"],
  orderedList: [".", ")"],
}

/** Lines of a sequence of blocks, with a blank line between them. */
const joinBlocks = (nodes: ReadonlyArray<JsonNode>, writer: Writer, top: boolean): string[] => {
  const out: string[] = []
  let previousType: string | undefined
  let previousChar = ""
  nodes.forEach((node, index) => {
    if (index > 0) out.push("")
    // Two lists of one kind in a row would merge; the second uses the other marker.
    const chars = LIST_CHARS[node.type ?? ""]
    const char =
      chars === undefined
        ? ""
        : previousType === node.type && previousChar === chars[0]
          ? chars[1]
          : chars[0]
    out.push(...blockLines(node, writer, top && index === 0, char))
    previousType = node.type
    previousChar = char
  })
  return out
}

/** Markdown from Tiptap JSON; `portable` unless `options.mode` says `lossless`. */
export const jsonToMarkdown = (json: JsonNode, options: MarkdownExportOptions = {}): string => {
  const lossless = options.mode === "lossless"
  const blockIds = options.blockIds ?? new Set<string>()
  const writer: Writer = {
    lossless,
    singleLine: false,
    resolveTitle: (targetType, targetId, title) =>
      targetId === null ? title : (options.resolveTitle?.({ targetType, targetId }) ?? title),
    resolveAnchor: (targetType, targetId, anchor) =>
      options.resolveAnchor?.({ targetType, targetId, anchor }) ?? anchor,
    selfId: options.docId ?? null,
    idOf: (node) => {
      const id = attr(node, "id")
      return typeof id === "string" && id.length > 0 && (lossless || blockIds.has(id)) ? id : null
    },
  }
  const children = childrenOf(json)
  const lines =
    children.length === 1 && isEmptyParagraph(children[0], writer)
      ? []
      : joinBlocks(children, writer, true)
  return `${lines.join("\n")}\n`
}
