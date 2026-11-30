/**
 * YAML front matter: the `---` block at the start of a Markdown file that carries a doc's
 * properties (`aliases`, `tags`, typed custom keys). Only the flat subset Obsidian writes is read:
 * `key: scalar`, `key: [a, b]` and block lists (`key:` then `  - item` lines). Nested maps and
 * other YAML are skipped. Parsing is line by line, linear in the input.
 */

export type FrontMatterScalar = string | number | boolean | null
export type FrontMatterValue = FrontMatterScalar | ReadonlyArray<string | number | boolean>

export interface FrontMatter {
  readonly data: Record<string, FrontMatterValue>
  /** The Markdown after the block; the whole input when there is no block. */
  readonly body: string
}

const OPEN = /^---[ \t]*\r?$/
const CLOSE = /^(?:---|\.\.\.)[ \t]*\r?$/
/** Matched against lines without trailing whitespace, so no two whitespace runs can overlap. */
const KEY_LINE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:"'][^:]*):(?:[ \t]+(.*))?$/
const ITEM_LINE = /^[ \t]*-(?:[ \t]+(.*))?$/
const PLAIN_KEY = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u
const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/
/** Plain scalars YAML would read as something other than the same string. */
const RESERVED = /^(?:true|false|yes|no|on|off|null|~|y|n)$/i

const unquote = (value: string): string | null => {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(value)
      return typeof parsed === "string" ? parsed : null
    } catch {
      return null
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  return null
}

/** Removes a ` # comment` from a plain scalar. */
const stripComment = (value: string): string => {
  const at = value.search(/[ \t]#/)
  return at === -1 ? value : value.slice(0, at).trimEnd()
}

const scalar = (raw: string): FrontMatterScalar => {
  const quoted = unquote(raw)
  if (quoted !== null) return quoted
  const value = stripComment(raw)
  if (value === "" || value === "~" || value === "null") return null
  if (value === "true") return true
  if (value === "false") return false
  if (NUMBER.test(value) && Number.isFinite(Number(value))) return Number(value)
  return value
}

/** Splits `[a, "b, c", 'd']` at top-level commas. */
const flowItems = (inner: string): string[] => {
  const items: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i]!
    if (quote !== null) {
      current += char
      if (char === "\\" && quote === '"') {
        current += inner[i + 1] ?? ""
        i += 1
      } else if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
      current += char
    } else if (char === ",") {
      items.push(current.trim())
      current = ""
    } else current += char
  }
  if (current.trim().length > 0) items.push(current.trim())
  return items
}

/**
 * Splits leading YAML front matter from a Markdown file. Without a well-formed block, `data` is
 * empty and `body` is the input unchanged.
 */
export const parseFrontMatter = (markdown: string): FrontMatter => {
  const lines = markdown.split("\n")
  if (lines.length < 2 || !OPEN.test(lines[0]!)) return { data: {}, body: markdown }
  let end = 1
  while (end < lines.length && !CLOSE.test(lines[end]!)) end += 1
  if (end === lines.length) return { data: {}, body: markdown }

  const data: Record<string, FrontMatterValue> = {}
  let index = 1
  while (index < end) {
    const line = lines[index]!.trimEnd()
    index += 1
    if (/^\s/.test(line) || line.trim().length === 0 || line.startsWith("#")) continue
    const match = KEY_LINE.exec(line)
    if (match === null) continue
    const key = unquote(match[1]!) ?? match[1]!.trimEnd()
    const value = (match[2] ?? "").trim()
    if (value.length === 0) {
      const items: Array<string | number | boolean> = []
      let nested = false
      while (index < end) {
        const next = lines[index]!.trimEnd()
        if (next.trim().length === 0) {
          index += 1
          continue
        }
        const item = ITEM_LINE.exec(next)
        if (item !== null) {
          const parsed = scalar((item[1] ?? "").trim())
          if (parsed !== null) items.push(parsed)
          index += 1
        } else if (/^\s/.test(next)) {
          // A nested map: not part of the supported subset.
          nested = true
          index += 1
        } else break
      }
      if (!nested) data[key] = items.length > 0 ? items : null
      continue
    }
    if (value.startsWith("[") && stripComment(value).endsWith("]")) {
      const inner = stripComment(value).slice(1, -1)
      data[key] = flowItems(inner).flatMap((item) => {
        const parsed = scalar(item)
        return parsed === null ? [] : [parsed]
      })
      continue
    }
    if (value.startsWith("{") || value.startsWith("|") || value.startsWith(">")) continue
    data[key] = scalar(value)
  }
  return { data, body: lines.slice(end + 1).join("\n") }
}

const writeScalar = (value: string | number | boolean | null): string => {
  if (value === null) return "null"
  if (typeof value === "boolean") return String(value)
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null"
  const plain =
    /^[\p{L}\p{N}][\p{L}\p{N} _./()+-]*$/u.test(value) &&
    !value.endsWith(" ") &&
    !RESERVED.test(value) &&
    !NUMBER.test(value)
  return plain ? value : JSON.stringify(value)
}

/**
 * Markdown with `data` as YAML front matter before `body`. Keys keep their order; lists are
 * written as block lists. Empty `data` returns `body` unchanged.
 */
export const writeFrontMatter = (
  data: Readonly<Record<string, FrontMatterValue>>,
  body: string,
): string => {
  const keys = Object.keys(data)
  if (keys.length === 0) return body
  const lines = ["---"]
  for (const key of keys) {
    const value = data[key]!
    const name = PLAIN_KEY.test(key) && !key.endsWith(" ") ? key : JSON.stringify(key)
    if (Array.isArray(value)) {
      if (value.length === 0) lines.push(`${name}: []`)
      else {
        lines.push(`${name}:`)
        for (const item of value as ReadonlyArray<string | number | boolean>) {
          lines.push(`  - ${writeScalar(item)}`)
        }
      }
    } else lines.push(`${name}: ${writeScalar(value as FrontMatterScalar)}`)
  }
  lines.push("---")
  return `${lines.join("\n")}\n${body}`
}
