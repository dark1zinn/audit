/**
 * Inline half of the Markdown dialect (`docs/user/markdown.md`): text with marks and
 * inline atoms, parsed from and written to one textblock's source.
 *
 * Parsing takes time linear in the input. Every lookup either moves forward through a cache
 * (`finder`), is bounded by a fixed limit, or uses a table built in one pass (bracket pairs, code
 * span closers). Emphasis uses a delimiter stack per character, so matching is amortised O(1).
 */
import type { JsonNode } from "./json.ts"
import { FOOTNOTE_ID, isTagPath } from "./sanitize.ts"
import { schema } from "./schema.ts"

export type JsonMark = { readonly type: string; readonly attrs?: Record<string, unknown> }

/** Longest construct the scanner looks ahead for (wikilink text, inline math, a link destination). */
const LOOKAHEAD = 2_048
/** CommonMark's escapable ASCII punctuation. */
const PUNCTUATION = /[!-/:-@[-`{-~]/
const WHITESPACE = /\s/
/** Letters and digits: `_` between two of them never delimits emphasis. */
const WORD = /[\p{L}\p{N}]/u
/** Unicode punctuation and symbols, for emphasis flanking. */
const PUNCTUATION_ANY = /[\p{P}\p{S}]/u
/** Characters of a tag path. */
export const TAG_CHAR = /[\p{L}\p{N}_/-]/u
/** A tag's `#` only starts a tag when the character before it is none of these. */
export const TAG_BLOCKER = /[\p{L}\p{N}_/#\])`$\\-]/u
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/y
const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
}
const AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/y
/** A destination `jsonToMarkdown` may write as an autolink, `<href>`. */
export const AUTOLINK_HREF = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/
const BREAK_TAG = /<br\s*\/?>/y
const BARE_URL = /https?:\/\//y
/** A task key such as `ENG-142`: a wikilink to a task. */
export const TASK_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/
/** A file name with an extension other than `.md`: a wikilink or embed to a file. */
export const FILE_NAME = /\.(?!md$)[A-Za-z0-9]{1,8}$/i
/** The empty comment that separates constructs without showing anything. */
export const BOUNDARY = "<!---->"

/** Mark types in schema rank order, which is how ProseMirror orders a text node's marks. */
const MARK_RANK = new Map(Object.keys(schema.marks).map((name, index) => [name, index]))
const rank = (mark: JsonMark) => MARK_RANK.get(mark.type) ?? MARK_RANK.size

/** The first index of `needle` at or after `from`, or `Infinity`; repeated forward calls are cheap. */
const finder = (source: string) => {
  const cache = new Map<string, { from: number; at: number }>()
  return (needle: string, from: number): number => {
    const hit = cache.get(needle)
    if (hit !== undefined && hit.from <= from && hit.at >= from) return hit.at
    const found = source.indexOf(needle, from)
    const at = found === -1 ? Infinity : found
    cache.set(needle, { from, at })
    return at
  }
}

/** Removes backslash escapes from raw text (titles, labels, alt text). */
export const unescapeRaw = (value: string): string => value.replaceAll(/\\([!-/:-@[-`{-~])/g, "$1")

/** Escapes the characters that end or split a raw span (wikilink titles, labels, alt text). */
export const escapeRaw = (value: string): string => {
  let out = ""
  for (const char of value) out += "\\`[]<|#".includes(char) ? `\\${char}` : char
  return out
}

// ---------------------------------------------------------------------------------------------
// Parsing

type Delimiter = {
  kind: "delim"
  /** `*`, `_`, `~`, `=`, or `u` for `<u>` / `</u>`. */
  char: string
  /** Characters still unmatched. */
  length: number
  readonly literal: string
  /** Length of the run as written, for CommonMark's "rule of 3". */
  readonly original: number
  readonly canOpen: boolean
  readonly canClose: boolean
  /** Marks this run opens, innermost first, and closes, innermost first. */
  readonly opens: string[]
  readonly closes: string[]
}

type Token =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "node"; node: JsonNode }
  | { kind: "link"; href: string; children: Token[] }
  | Delimiter

/** `finder`'s lookup: the first index of a needle at or after an index, or `Infinity`. */
type Find = (needle: string, from: number) => number

/** Bracket pairs `[`…`]`, skipping escapes, code spans and comments. Built in one pass. */
const bracketPairs = (source: string, codeSpans: ReadonlyMap<number, number>, next: Find) => {
  const pairs = new Map<number, number>()
  const open: number[] = []
  let i = 0
  while (i < source.length) {
    const char = source[i]!
    if (char === "\\") {
      i += 2
      continue
    }
    const span = codeSpans.get(i)
    if (span !== undefined) {
      i = span
      continue
    }
    if (char === "<" && source.startsWith("<!--", i)) {
      const end = next("-->", i + 4)
      if (end !== Infinity) {
        i = end + 3
        continue
      }
    }
    if (char === "[") open.push(i)
    else if (char === "]" && open.length > 0) pairs.set(open.pop()!, i)
    i += 1
  }
  return pairs
}

/**
 * Code spans: start index of an opening backtick run → index after its closing run. A closer is the
 * next run of exactly the same length on the same line. Escaped backticks open nothing.
 */
const codeSpanTable = (source: string, next: Find) => {
  const runs: Array<{ start: number; length: number }> = []
  for (let i = 0; i < source.length;) {
    if (source[i] !== "`") {
      i += 1
      continue
    }
    const start = i
    while (source[i] === "`") i += 1
    runs.push({ start, length: i - start })
  }
  const byLength = new Map<number, number[]>()
  runs.forEach((run, index) => {
    const list = byLength.get(run.length) ?? []
    list.push(index)
    byLength.set(run.length, list)
  })
  const cursor = new Map<number, number>()
  const spans = new Map<number, number>()
  let i = 0
  let r = 0
  while (r < runs.length) {
    const run = runs[r]!
    // Runs before `i` were swallowed by an earlier span; an escaped first backtick shortens a run.
    if (run.start < i) {
      r += 1
      continue
    }
    let start = run.start
    let length = run.length
    if (isEscaped(source, start)) {
      start += 1
      length -= 1
      if (length === 0) {
        r += 1
        continue
      }
    }
    const list = byLength.get(length) ?? []
    let at = cursor.get(length) ?? 0
    while (at < list.length && list[at]! <= r) at += 1
    cursor.set(length, at)
    const closer = at < list.length ? runs[list[at]!]! : undefined
    if (closer !== undefined && next("\n", start) > closer.start) {
      spans.set(start, closer.start + closer.length)
      i = closer.start + closer.length
      r = list[at]! + 1
    } else {
      i = run.start + run.length
      r += 1
    }
  }
  return spans
}

/** Whether the character at `index` follows an odd run of backslashes. */
export const isEscaped = (source: string, index: number): boolean => {
  let count = 0
  for (let at = index - 1; source[at] === "\\"; at--) count += 1
  return count % 2 === 1
}

/** The payload of a lossless `<!--audit:…-->` comment starting at `at`, with the index after it. */
export const auditComment = (
  source: string,
  at: number,
): { payload: string; end: number } | null => {
  if (!source.startsWith("<!--audit:", at)) return null
  const close = source.indexOf("-->", at + 10)
  if (close === -1 || close - at > LOOKAHEAD) return null
  return { payload: source.slice(at + 10, close), end: close + 3 }
}

export interface TargetAttrs {
  targetType: string
  targetId: string | null
  anchor: string | null
  title: string
}

/** `type:id#anchor` from a lossless comment; `null` when malformed. */
export const parseTargetPayload = (
  payload: string,
): { targetType: string; targetId: string | null; anchor: string | null } | null => {
  const match = /^([a-z]+):([0-9a-fA-F-]*)(?:#(.*))?$/.exec(payload)
  if (match === null) return null
  let anchor: string | null = null
  if (match[3] !== undefined) {
    try {
      anchor = decodeURIComponent(match[3])
    } catch {
      return null
    }
  }
  return { targetType: match[1]!, targetId: match[2] === "" ? null : match[2]!, anchor }
}

/** Splits raw `[[…]]` text at the first unescaped `char`. */
const splitRaw = (value: string, char: string): [string, string | null] => {
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\") i += 1
    else if (value[i] === char) return [value.slice(0, i), value.slice(i + 1)]
  }
  return [value, null]
}

/**
 * Attributes of a wikilink or embed from the text inside `[[…]]` and an optional lossless payload.
 * `null` when the text names nothing.
 */
export const parseTarget = (
  inner: string,
  payload: string | null,
): (TargetAttrs & { alias: string | null }) | null => {
  const [target, aliasRaw] = splitRaw(inner, "|")
  const alias = aliasRaw === null || aliasRaw.length === 0 ? null : unescapeRaw(aliasRaw)
  const exact = payload === null ? null : parseTargetPayload(payload)
  let targetType: string
  let title: string
  let anchor: string | null = null
  const visibleAnchor = (raw: string) => {
    const [name, rest] = splitRaw(raw, "#")
    title = unescapeRaw(name)
    anchor = rest === null || rest.length === 0 ? null : unescapeRaw(rest)
  }
  const type = exact?.targetType
  if (type === "user" || (type === undefined && target.startsWith("@"))) {
    targetType = "user"
    title = unescapeRaw(target.startsWith("@") ? target.slice(1) : target)
  } else if (type === "channel" || (type === undefined && target.startsWith("~"))) {
    targetType = "channel"
    title = unescapeRaw(target.startsWith("~") ? target.slice(1) : target)
  } else {
    // `[[#Heading]]` and `[[#^id]]` (no title) link to a heading or block of the same doc.
    title = ""
    visibleAnchor(target)
    targetType = type ?? (TASK_KEY.test(title) ? "task" : FILE_NAME.test(title) ? "file" : "doc")
  }
  if (exact !== null) anchor = exact.anchor
  if (title.length === 0 && anchor === null) return null
  return { targetType, targetId: exact?.targetId ?? null, anchor, title, alias }
}

interface Scanner {
  readonly source: string
  readonly links: boolean
}

const tokenize = ({ source, links }: Scanner): Token[] => {
  const tokens: Token[] = []
  const next = finder(source)
  const codeSpans = codeSpanTable(source, next)
  const pairs = links ? bracketPairs(source, codeSpans, next) : new Map<number, number>()
  let buffer = ""
  /** Index just after the last comment: a tag may start there. */
  let boundary = -1
  const flush = () => {
    if (buffer.length > 0) tokens.push({ kind: "text", value: buffer })
    buffer = ""
  }
  const push = (token: Token) => {
    flush()
    tokens.push(token)
  }
  const oneLine = (from: number, to: number) => next("\n", from) >= to
  const freeCache = new Map<string, { from: number; at: number }>()
  /** Like `next`, skipping escaped occurrences; forward calls share the scan. */
  const nextFree = (needle: string, from: number): number => {
    const hit = freeCache.get(needle)
    if (hit !== undefined && hit.from <= from && hit.at >= from) return hit.at
    let at = next(needle, from)
    while (at !== Infinity && isEscaped(source, at)) at = next(needle, at + 1)
    freeCache.set(needle, { from, at })
    return at
  }

  /** The token and end index of the construct at `i`, or `null` when the character is literal. */
  const construct = (i: number): { token: Token | null; end: number; trim?: number } | null => {
    const char = source[i]!
    const prev = source[i - 1]
    switch (char) {
      case "\\": {
        const following = source[i + 1]
        if (following === "\n")
          return { token: { kind: "node", node: { type: "hardBreak" } }, end: i + 2 }
        if (following !== undefined && PUNCTUATION.test(following)) {
          return { token: { kind: "text", value: following }, end: i + 2 }
        }
        return null
      }
      case "`": {
        const end = codeSpans.get(i)
        if (end === undefined) {
          let run = i
          while (source[run] === "`") run += 1
          return { token: { kind: "text", value: source.slice(i, run) }, end: run }
        }
        let length = 0
        while (source[i + length] === "`") length += 1
        let body = source.slice(i + length, end - length)
        if (
          body.length >= 2 &&
          body.startsWith(" ") &&
          body.endsWith(" ") &&
          body.trim().length > 0
        ) {
          body = body.slice(1, -1)
        }
        return { token: { kind: "code", value: body }, end }
      }
      case "&": {
        ENTITY.lastIndex = i
        const match = ENTITY.exec(source)
        if (match === null) return null
        const code =
          match[1] !== undefined
            ? Number(match[1])
            : match[2] !== undefined
              ? Number.parseInt(match[2], 16)
              : undefined
        const value =
          code === undefined
            ? NAMED[match[3]!]!
            : code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
              ? "\ufffd"
              : String.fromCodePoint(code)
        return { token: { kind: "text", value }, end: i + match[0].length }
      }
      case "<": {
        if (source.startsWith("<!--", i)) {
          const end = next("-->", i + 4)
          if (end === Infinity) return null
          boundary = end + 3
          return { token: null, end: end + 3 }
        }
        BREAK_TAG.lastIndex = i
        const br = BREAK_TAG.exec(source)
        if (br !== null)
          return { token: { kind: "node", node: { type: "hardBreak" } }, end: i + br[0].length }
        if (source.startsWith("<u>", i) || source.startsWith("</u>", i)) {
          const opening = source[i + 1] === "u"
          const literal = opening ? "<u>" : "</u>"
          return {
            token: {
              kind: "delim",
              char: "u",
              length: 1,
              literal,
              original: 1,
              canOpen: opening,
              canClose: !opening,
              opens: [],
              closes: [],
            },
            end: i + literal.length,
          }
        }
        if (!links) return null
        AUTOLINK.lastIndex = i
        const auto = AUTOLINK.exec(source)
        if (auto === null || auto[1]!.length > LOOKAHEAD) return null
        return {
          token: { kind: "link", href: auto[1]!, children: [{ kind: "text", value: auto[1]! }] },
          end: i + auto[0].length,
        }
      }
      case "[":
        return bracket(i)
      case "*":
      case "_":
      case "~":
      case "=": {
        let end = i
        while (source[end] === char) end += 1
        const length = end - i
        if ((char === "~" || char === "=") && length !== 2) {
          return { token: { kind: "text", value: source.slice(i, end) }, end }
        }
        const after = source[end]
        const left = flanks("open", prev, after)
        const right = flanks("close", prev, after)
        const punctBefore = prev !== undefined && PUNCTUATION_ANY.test(prev)
        const punctAfter = after !== undefined && PUNCTUATION_ANY.test(after)
        const canOpen = char === "_" ? left && (!right || punctBefore) : left
        const canClose = char === "_" ? right && (!left || punctAfter) : right
        return {
          token: {
            kind: "delim",
            char,
            length,
            literal: char,
            original: length,
            canOpen,
            canClose,
            opens: [],
            closes: [],
          },
          end,
        }
      }
      case "$":
        return math(i)
      case "#": {
        if (!(prev === undefined || boundary === i || !TAG_BLOCKER.test(prev))) return null
        let end = i + 1
        while (end < source.length && end - i <= 200 && TAG_CHAR.test(source[end]!)) end += 1
        while (end > i + 1 && source[end - 1] === "/") end -= 1
        const path = source.slice(i + 1, end).toLowerCase()
        if (!isTagPath(path)) return null
        return { token: { kind: "node", node: { type: "tag", attrs: { path } } }, end }
      }
      case "h": {
        if (!links || !(prev === undefined || /[\s(*_~=]/.test(prev) || boundary === i)) return null
        BARE_URL.lastIndex = i
        if (BARE_URL.exec(source) === null) return null
        let end = i
        while (end < source.length && !/[\s<]/.test(source[end]!)) end += 1
        // Trailing punctuation ends the sentence, not the URL; so does an unbalanced `)`.
        for (;;) {
          const last = source[end - 1]!
          if (/[?!.,:*_~'";]/.test(last)) end -= 1
          else if (last === ")") {
            const href = source.slice(i, end)
            if (href.split("(").length >= href.split(")").length) break
            end -= 1
          } else break
        }
        const href = source.slice(i, end)
        if (href.length <= 8 || href.length > LOOKAHEAD) return null
        return { token: { kind: "link", href, children: [{ kind: "text", value: href }] }, end }
      }
      case "\n": {
        // A soft line break is a space; two trailing spaces make it a hard break.
        let trim = 0
        while (i - trim - 1 >= last && source[i - trim - 1] === " ") trim += 1
        const token: Token =
          trim >= 2 ? { kind: "node", node: { type: "hardBreak" } } : { kind: "text", value: " " }
        return { token, end: i + 1, trim }
      }
      default:
        return null
    }
  }

  const math = (i: number): { token: Token; end: number } | null => {
    const first = source[i + 1]
    if (first === undefined || first === "$" || WHITESPACE.test(first)) return null
    const close = nextFree("$", i + 1)
    if (close === Infinity || close - i > LOOKAHEAD || !oneLine(i, close)) return null
    if (WHITESPACE.test(source[close - 1]!) || /\d/.test(source[close + 1] ?? "")) return null
    const latex = source.slice(i + 1, close)
    return {
      token: { kind: "node", node: { type: "mathInline", attrs: { latex } } },
      end: close + 1,
    }
  }

  const bracket = (i: number): { token: Token; end: number } | null => {
    // `[[wikilink]]`, then an optional lossless comment.
    if (source[i + 1] === "[") {
      let close = nextFree("]]", i + 2)
      if (close !== Infinity && close - i <= LOOKAHEAD && oneLine(i, close)) {
        // `[[a]]]` closes at the last pair of brackets.
        while (source[close + 2] === "]") close += 1
        const comment = auditComment(source, close + 2)
        const attrs = parseTarget(source.slice(i + 2, close), comment?.payload ?? null)
        if (attrs !== null) {
          return {
            token: { kind: "node", node: { type: "wikilink", attrs: { ...attrs } } },
            end: comment?.end ?? close + 2,
          }
        }
      }
    }
    // `[^id]` footnote reference.
    if (source[i + 1] === "^") {
      const close = next("]", i + 2)
      if (close - i <= 66) {
        const id = source.slice(i + 2, close)
        if (FOOTNOTE_ID.test(id)) {
          return {
            token: { kind: "node", node: { type: "footnoteRef", attrs: { id } } },
            end: close + 1,
          }
        }
      }
    }
    const close = pairs.get(i)
    if (close === undefined || source[close + 1] !== "(") return null
    const destination = linkDestination(close + 2)
    if (destination === null) return null
    const label = source.slice(i + 1, close)
    const mention = /^audit:([a-z]+)\/(.+)$/.exec(destination.href)
    if (label.startsWith("@") && mention !== null) {
      const name = unescapeRaw(label.slice(1))
      return {
        token: {
          kind: "node",
          node: {
            type: "mention",
            attrs: { id: mention[2], type: mention[1], label: name.length === 0 ? null : name },
          },
        },
        end: destination.end,
      }
    }
    return {
      token: {
        kind: "link",
        href: destination.href,
        children: tokenize({ source: label, links: false }),
      },
      end: destination.end,
    }
  }

  /** `(dest "title")` starting after the `(`; the title is read and dropped. */
  const linkDestination = (start: number): { href: string; end: number } | null => {
    let at = start
    let href: string
    if (source[at] === "<") {
      const close = nextFree(">", at + 1)
      if (close === Infinity || close - at > LOOKAHEAD || !oneLine(at, close)) return null
      const inner = source.slice(at + 1, close)
      for (let lt = inner.indexOf("<"); lt !== -1; lt = inner.indexOf("<", lt + 1)) {
        if (!isEscaped(source, at + 1 + lt)) return null
      }
      href = unescapeRaw(inner)
      at = close + 1
    } else {
      const space = Math.min(next(" ", at), next("\t", at), next("\n", at))
      let close = next(")", at)
      if (close === Infinity) return null
      // One level of parentheses inside a bare destination, as in Wikipedia links.
      if (next("(", at) < close) close = next(")", close + 1)
      if (close === Infinity) return null
      const end = Math.min(close, space)
      href = unescapeRaw(source.slice(at, end))
      at = end
    }
    if (href.length > LOOKAHEAD) return null
    if (source[at] === " " && /["'(]/.test(source[at + 1] ?? "")) {
      const quote = source[at + 1] === "(" ? ")" : source[at + 1]!
      const close = next(quote, at + 2)
      if (close === Infinity || close - at > LOOKAHEAD || !oneLine(at, close)) return null
      at = close + 1
    }
    if (source[at] !== ")") return null
    return { href, end: at + 1 }
  }

  let i = 0
  let last = 0
  while (i < source.length) {
    const found = construct(i)
    if (found === null) {
      i += 1
      continue
    }
    buffer += source.slice(last, i - (found.trim ?? 0))
    if (found.token !== null) {
      if (found.token.kind === "text") buffer += found.token.value
      else push(found.token)
    }
    i = found.end
    last = i
  }
  buffer += source.slice(last)
  flush()
  return tokens
}

const emphasisMark = (char: string, use: number): string => {
  if (char === "~") return "strike"
  if (char === "=") return "highlight"
  if (char === "u") return "underline"
  return use === 2 ? "bold" : "italic"
}

/** The opener stack a delimiter waits on: character, run length mod 3, whether it can close. */
const stackKey = (delimiter: Delimiter) =>
  `${delimiter.char}${delimiter.original % 3}${delimiter.canClose ? 1 : 0}`

/** Matches emphasis delimiters with one opener stack per character (CommonMark, simplified). */
const matchDelimiters = (tokens: Token[]): void => {
  // Openers by character, run length mod 3 and whether they can also close, so the nearest
  // opener CommonMark's "rule of 3" allows is the top of one of a few stacks.
  const stacks = new Map<string, number[]>()
  tokens.forEach((token, index) => {
    if (token.kind !== "delim") return
    while (token.canClose && token.length > 0) {
      let best: number | undefined
      let bestStack: number[] | undefined
      for (const [name, stack] of stacks) {
        const top = stack[stack.length - 1]
        if (!name.startsWith(token.char) || top === undefined) continue
        const opener = tokens[top] as Delimiter
        const multiple = (opener.original + token.original) % 3 === 0
        const both = opener.original % 3 === 0 && token.original % 3 === 0
        if ((token.canOpen || opener.canClose) && multiple && !both && token.char !== "u") continue
        if (best === undefined || top > best) {
          best = top
          bestStack = stack
        }
      }
      if (best === undefined || bestStack === undefined) break
      const opener = tokens[best] as Delimiter
      const pairs = token.char === "*" || token.char === "_"
      const use = pairs ? (opener.length >= 2 && token.length >= 2 ? 2 : 1) : opener.length
      const mark = emphasisMark(token.char, use)
      opener.opens.push(mark)
      opener.length -= use
      token.closes.push(mark)
      token.length -= use
      if (opener.length === 0) bestStack.pop()
      // Delimiters between the pair can no longer match outside it.
      for (const stack of stacks.values()) {
        while (stack.length > 0 && stack[stack.length - 1]! > best) stack.pop()
      }
    }
    if (token.canOpen && token.length > 0) {
      const name = stackKey(token)
      const stack = stacks.get(name) ?? []
      stack.push(index)
      stacks.set(name, stack)
    }
  })
}

/** Appends a node, merging text into a preceding text node with the same marks. */
const append = (nodes: JsonNode[], node: JsonNode): void => {
  const previous = nodes[nodes.length - 1]
  if (
    node.type === "text" &&
    previous?.type === "text" &&
    JSON.stringify(previous.marks ?? []) === JSON.stringify(node.marks ?? [])
  ) {
    nodes[nodes.length - 1] = { ...previous, text: `${previous.text ?? ""}${node.text ?? ""}` }
    return
  }
  nodes.push(node)
}

const flatten = (
  tokens: Token[],
  active: Map<string, number>,
  link: JsonMark | null,
  out: JsonNode[],
) => {
  const marks = (): JsonMark[] | undefined => {
    const list: JsonMark[] = link === null ? [] : [link]
    for (const [type, count] of active) if (count > 0) list.push({ type })
    return list.length > 0 ? list.toSorted((a, b) => rank(a) - rank(b)) : undefined
  }
  const withMarks = (node: JsonNode, extra?: JsonMark): JsonNode => {
    const list = extra === undefined ? marks() : [extra]
    return list === undefined ? node : { ...node, marks: list }
  }
  for (const token of tokens) {
    switch (token.kind) {
      case "text":
        if (token.value.length > 0) append(out, withMarks({ type: "text", text: token.value }))
        break
      case "code":
        append(out, withMarks({ type: "text", text: token.value }, { type: "code" }))
        break
      case "node":
        append(out, withMarks(token.node))
        break
      case "link":
        flatten(token.children, new Map(active), { type: "link", attrs: { href: token.href } }, out)
        break
      case "delim": {
        for (const mark of token.closes) active.set(mark, (active.get(mark) ?? 1) - 1)
        if (token.length > 0) {
          const literal = token.char === "u" ? token.literal : token.char.repeat(token.length)
          append(out, withMarks({ type: "text", text: literal }))
        }
        for (const mark of token.opens.toReversed()) active.set(mark, (active.get(mark) ?? 0) + 1)
        break
      }
    }
  }
}

const resolve = (tokens: Token[]): Token[] => {
  matchDelimiters(tokens)
  for (const token of tokens) if (token.kind === "link") resolve(token.children)
  return tokens
}

/** Inline Markdown into text nodes with marks, inline atoms and hard breaks. */
export const parseInline = (source: string): JsonNode[] => {
  const out: JsonNode[] = []
  flatten(resolve(tokenize({ source, links: true })), new Map(), null, out)
  return out
}

// ---------------------------------------------------------------------------------------------
// Writing

export interface InlineWriter {
  readonly lossless: boolean
  /** Table cells and headings write every hard break as `<br>`, never as a line break. */
  readonly singleLine: boolean
  readonly resolveTitle: (targetType: string, targetId: string | null, title: string) => string
  readonly resolveAnchor: (targetType: string, targetId: string | null, anchor: string) => string
  /** The exported doc's id; portable links to it are same-note links, `[[#anchor]]`. */
  readonly selfId: string | null
}

type Piece =
  | { kind: "text"; raw: string }
  | { kind: "syntax"; value: string; flank?: "open" | "close" }
  | { kind: "atom"; value: string; atom: "tag" | "math" | "footnote" | "other" }
  | { kind: "break"; value: string; newline: boolean }

const DELIMITERS: Readonly<Record<string, readonly [string, string, boolean]>> = {
  bold: ["**", "**", true],
  italic: ["*", "*", true],
  strike: ["~~", "~~", true],
  highlight: ["==", "==", true],
  underline: ["<u>", "</u>", false],
}

const sameMark = (a: JsonMark, b: JsonMark) =>
  a.type === b.type && (a.type !== "link" || a.attrs?.href === b.attrs?.href)

const hasCode = (node: JsonNode) => (node.marks ?? []).some((mark) => mark.type === "code")

/** Marks the writer represents with delimiters, in rank order; `code` is written as a span. */
const writableMarks = (node: JsonNode): JsonMark[] =>
  (node.marks ?? [])
    .filter((mark) => mark.type === "link" || DELIMITERS[mark.type] !== undefined)
    .toSorted((a, b) => rank(a) - rank(b))

const linkDestinationText = (href: string): string =>
  href.length === 0 || /[\s()<>[\]\\]/.test(href)
    ? `<${href.replaceAll(/[\\<>[\]]/g, (char) => `\\${char}`)}>`
    : href

const codeSpan = (text: string): string => {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  const fence = "`".repeat(longest + 1)
  const pad =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0)
      ? " "
      : ""
  return `${fence}${pad}${text}${pad}${fence}`
}

/** The Markdown of a wikilink or embed target, `[[…]]` plus the lossless comment. */
export const writeTarget = (node: JsonNode, writer: InlineWriter, withAlias: boolean): string => {
  const attrs = node.attrs ?? {}
  const targetType = typeof attrs.targetType === "string" ? attrs.targetType : "doc"
  const targetId = typeof attrs.targetId === "string" ? attrs.targetId : null
  const anchor = typeof attrs.anchor === "string" ? attrs.anchor : null
  const stored = typeof attrs.title === "string" ? attrs.title : ""
  // Lossless import reads the title back from the visible text, so it stays the stored one.
  // Portable output writes a link into the exported doc itself as a same-note `[[#anchor]]`.
  const self =
    !writer.lossless && targetId !== null && targetId === writer.selfId && anchor !== null
  const title = writer.lossless
    ? stored
    : self
      ? ""
      : writer.resolveTitle(targetType, targetId, stored)
  let visible: string
  if (targetType === "user") visible = `@${escapeRaw(title)}`
  else if (targetType === "channel") visible = `~${escapeRaw(title)}`
  else {
    // A leading `@` or `~` would read as a person or a channel.
    visible = `${/^[@~]/.test(title) ? "\\" : ""}${escapeRaw(title)}`
    if (anchor !== null) {
      const shown = anchor.startsWith("^")
        ? anchor
        : writer.resolveAnchor(targetType, targetId, anchor)
      visible += `#${escapeRaw(shown)}`
    }
  }
  const alias = typeof attrs.alias === "string" && attrs.alias.length > 0 ? attrs.alias : null
  if (withAlias && alias !== null) visible += `|${escapeRaw(alias)}`
  const payload = writer.lossless
    ? `<!--audit:${targetType}:${targetId ?? ""}${anchor === null ? "" : `#${encodeURIComponent(anchor)}`}-->`
    : ""
  return `[[${visible}]]${payload}`
}

const atomPiece = (node: JsonNode, writer: InlineWriter): Piece => {
  const attrs = node.attrs ?? {}
  switch (node.type) {
    case "wikilink":
      return { kind: "atom", value: writeTarget(node, writer, true), atom: "other" }
    case "tag":
      return { kind: "atom", value: `#${String(attrs.path ?? "")}`, atom: "tag" }
    case "mathInline":
      return { kind: "atom", value: `$${String(attrs.latex ?? "")}$`, atom: "math" }
    case "footnoteRef":
      return { kind: "atom", value: `[^${String(attrs.id ?? "")}]`, atom: "footnote" }
    case "mention": {
      const label = typeof attrs.label === "string" ? attrs.label : null
      return {
        kind: "atom",
        value: `[@${escapeRaw(label ?? "")}](audit:${String(attrs.type ?? "user")}/${String(attrs.id ?? "")})`,
        atom: "other",
      }
    }
    default:
      return { kind: "text", raw: "" }
  }
}

/** Escapes one text piece given the output characters around it. */
const escapeText = (
  raw: string,
  before: string | undefined,
  after: string | undefined,
  encodeStart: boolean,
  encodeEnd: boolean,
): string => {
  let out = ""
  const chars = [...raw]
  chars.forEach((char, index) => {
    const prev = index === 0 ? before : chars[index - 1]
    const next = index === chars.length - 1 ? after : chars[index + 1]
    const edge = (index === 0 && encodeStart) || (index === chars.length - 1 && encodeEnd)
    if (char === "\n" || char === "\r" || (edge && WHITESPACE.test(char))) {
      out += `&#${char.codePointAt(0)};`
      return
    }
    switch (char) {
      case "\\":
      case "`":
      case "*":
      case "[":
      case "]":
      case "$":
        out += `\\${char}`
        return
      case "_":
        out +=
          prev !== undefined && next !== undefined && WORD.test(prev) && WORD.test(next)
            ? char
            : "\\_"
        return
      case "~":
      case "=":
        out += prev === char || next === char ? `\\${char}` : char
        return
      case "<":
        out += next !== undefined && /[A-Za-z/!?]/.test(next) ? "\\<" : char
        return
      case "!":
        out += next === "[" ? "\\!" : char
        return
      case "#":
        out += next !== undefined && TAG_CHAR.test(next) ? "\\#" : char
        return
      case "^":
        // ` ^id` ends a block; `[^id]` is a footnote reference.
        out += prev === undefined || prev === "[" || WHITESPACE.test(prev) ? "\\^" : char
        return
      case "&":
        out += next === "#" || (next !== undefined && /[A-Za-z]/.test(next)) ? "\\&" : char
        return
      case ":":
        out += next === "/" ? "\\:" : char
        return
      default:
        out += char
    }
  })
  return out
}

/** Textblock content as pieces: delimiters, atoms, breaks and raw text. */
const pieces = (nodes: ReadonlyArray<JsonNode>, writer: InlineWriter): Piece[] => {
  type Segment = { node: JsonNode; marks: JsonMark[] }
  const segments: Segment[] = []
  for (const node of nodes) {
    if (node.type === "text" && (node.text ?? "").length === 0) continue
    let item = node
    if (node.type === "mention" && !writer.lossless) {
      const label =
        typeof node.attrs?.label === "string" ? node.attrs.label : String(node.attrs?.id ?? "")
      item = { type: "text", text: `@${label}` }
    }
    // Only text keeps marks: the sanitiser stores inline atoms and hard breaks without them.
    const marks = item.type === "text" ? writableMarks(item) : []
    const previous = segments[segments.length - 1]
    if (
      item.type === "text" &&
      previous?.node.type === "text" &&
      hasCode(item) === hasCode(previous.node) &&
      previous.marks.length === marks.length &&
      previous.marks.every((mark, index) => sameMark(mark, marks[index]!))
    ) {
      previous.node = { ...previous.node, text: `${previous.node.text ?? ""}${item.text ?? ""}` }
      continue
    }
    segments.push({ node: item, marks })
  }

  const out: Piece[] = []
  const stack: JsonMark[] = []
  const close = (mark: JsonMark) => {
    if (mark.type === "link") {
      out.push({
        kind: "syntax",
        value: `](${linkDestinationText(String(mark.attrs?.href ?? ""))})`,
      })
    } else {
      const [, closing, flanking] = DELIMITERS[mark.type]!
      out.push({ kind: "syntax", value: closing, ...(flanking ? { flank: "close" as const } : {}) })
    }
  }
  const runLength = (from: number, mark: JsonMark) => {
    let end = from
    while (end < segments.length && segments[end]!.marks.some((other) => sameMark(other, mark)))
      end += 1
    return end - from
  }

  segments.forEach((segment, index) => {
    const { node, marks } = segment
    let keep = 0
    while (keep < stack.length && marks.some((mark) => sameMark(mark, stack[keep]!))) keep += 1
    while (stack.length > keep) close(stack.pop()!)

    // A link whose text is its destination is written as an autolink, `<href>`.
    const link = marks.find((mark) => mark.type === "link")
    const href = String(link?.attrs?.href ?? "")
    if (
      link !== undefined &&
      !stack.some((mark) => mark.type === "link") &&
      marks.length === 1 &&
      node.type === "text" &&
      node.text === href &&
      AUTOLINK_HREF.test(href) &&
      runLength(index, link) === 1
    ) {
      out.push({ kind: "syntax", value: `<${href}>` })
      return
    }

    const opening = marks
      .filter((mark) => !stack.some((open) => sameMark(open, mark)))
      .map((mark) => ({ mark, length: runLength(index, mark) }))
      .toSorted((a, b) => b.length - a.length || rank(a.mark) - rank(b.mark))
    for (const { mark } of opening) {
      stack.push(mark)
      if (mark.type === "link") out.push({ kind: "syntax", value: "[" })
      else {
        const [opener, , flanking] = DELIMITERS[mark.type]!
        out.push({ kind: "syntax", value: opener, ...(flanking ? { flank: "open" as const } : {}) })
      }
    }

    if (node.type === "text") {
      const code = hasCode(node)
      out.push(
        code
          ? { kind: "syntax", value: codeSpan(node.text ?? "") }
          : { kind: "text", raw: node.text ?? "" },
      )
    } else if (node.type === "hardBreak") {
      const more = index < segments.length - 1
      out.push(
        !writer.singleLine && more
          ? { kind: "break", value: "\\\n", newline: true }
          : { kind: "break", value: "<br>", newline: false },
      )
    } else {
      out.push(atomPiece(node, writer))
    }
  })
  while (stack.length > 0) close(stack.pop()!)
  return out
}

const firstChar = (piece: Piece | undefined): string | undefined => {
  if (piece === undefined) return undefined
  if (piece.kind === "text") return piece.raw[0]
  if (piece.kind === "break" && piece.newline) return undefined
  return piece.value[0]
}

/** Whether a delimiter with these neighbours flanks like `side` (line edges count as spaces). */
const flanks = (side: "open" | "close", before: string | undefined, after: string | undefined) => {
  const spaceBefore = before === undefined || WHITESPACE.test(before)
  const spaceAfter = after === undefined || WHITESPACE.test(after)
  const punctBefore = before !== undefined && PUNCTUATION_ANY.test(before)
  const punctAfter = after !== undefined && PUNCTUATION_ANY.test(after)
  return side === "open"
    ? !spaceAfter && (!punctAfter || spaceBefore || punctBefore)
    : !spaceBefore && (!punctBefore || spaceAfter || punctAfter)
}

/** A textblock's inline content as Markdown; hard breaks may make it span lines. */
export const writeInline = (nodes: ReadonlyArray<JsonNode>, writer: InlineWriter): string => {
  const list = pieces(nodes, writer)
  const chunks: Chunk[] = []
  let written = ""
  let afterTag = false
  let afterMath = false
  const emit = (value: string, flank?: "open" | "close") => {
    if (value.length > 0) {
      const first = value[0]!
      if ((afterTag && TAG_CHAR.test(first)) || (afterMath && /\d/.test(first))) {
        chunks.push({ value: BOUNDARY })
        written += BOUNDARY
      }
    }
    afterTag = false
    afterMath = false
    chunks.push(flank === undefined ? { value } : { value, flank })
    written += value
  }
  list.forEach((piece, index) => {
    const prevPiece = list[index - 1]
    const nextPiece = list[index + 1]
    switch (piece.kind) {
      case "text": {
        const lineStart =
          prevPiece === undefined || (prevPiece.kind === "break" && prevPiece.newline)
        const lineEnd = nextPiece === undefined || (nextPiece.kind === "break" && nextPiece.newline)
        const encodeStart =
          lineStart || (prevPiece?.kind === "syntax" && prevPiece.flank === "open")
        const encodeEnd = lineEnd || (nextPiece?.kind === "syntax" && nextPiece.flank === "close")
        const before = lineStart ? undefined : written[written.length - 1]
        emit(escapeText(piece.raw, before, firstChar(nextPiece), encodeStart, encodeEnd))
        break
      }
      case "atom": {
        const before = written[written.length - 1]
        const prefix =
          piece.atom === "tag" &&
          before !== undefined &&
          before !== "\n" &&
          TAG_BLOCKER.test(before)
            ? BOUNDARY
            : ""
        emit(`${prefix}${piece.value}`)
        afterTag = piece.atom === "tag"
        afterMath = piece.atom === "math"
        if (
          piece.atom === "footnote" &&
          nextPiece?.kind === "text" &&
          nextPiece.raw.startsWith(":")
        ) {
          // `[^id]:` at a line start would be a footnote definition.
          emit("\\:")
          list[index + 1] = { kind: "text", raw: nextPiece.raw.slice(1) }
        }
        break
      }
      case "syntax":
        emit(piece.value, piece.flank)
        break
      default:
        emit(piece.value)
    }
  })

  const relaxed = joinChunks(chunks, false)
  return sameInline(parseInline(relaxed), nodes, writer) ? relaxed : joinChunks(chunks, true)
}

type Chunk = { value: string; flank?: "open" | "close" }

/**
 * Joins written chunks, adding a boundary comment where an emphasis delimiter would not flank.
 * `strict` also isolates delimiters that could both open and close, for the rare runs the
 * nearest-match rule would pair differently from how they were written.
 */
const joinChunks = (chunks: ReadonlyArray<Chunk>, strict: boolean): string => {
  let out = ""
  const following: Array<Chunk | undefined> = []
  for (let index = chunks.length - 1, next: Chunk | undefined; index >= 0; index--) {
    following[index] = next
    if (chunks[index]!.value.length > 0) next = chunks[index]
  }
  chunks.forEach((chunk, index) => {
    const next = following[index]
    const after = next?.value[0]
    const before = out[out.length - 1]
    if (
      chunk.flank === "open" &&
      (!flanks("open", before, after) || (strict && flanks("close", before, after)))
    ) {
      out += BOUNDARY
    }
    out += chunk.value
    if (chunk.flank !== "close") return
    // A closer and an opener of one character would merge into one delimiter run.
    const merges = next?.flank === "open" && next.value[0] === chunk.value[0]
    if (merges || !flanks("close", before, after) || (strict && flanks("open", before, after))) {
      out += BOUNDARY
    }
  })
  return out
}

/** Text with its marks (atoms by type only): what a written textblock must read back as. */
const inlineSignature = (nodes: ReadonlyArray<JsonNode>, writer: InlineWriter | null): string[] => {
  const out: string[] = []
  let key: string | null = null
  for (const node of nodes) {
    let text: string | undefined
    let marks: ReadonlyArray<JsonMark> = []
    if (node.type === "text") {
      text = node.text ?? ""
      marks = node.marks ?? []
    } else if (node.type === "mention" && writer !== null && !writer.lossless) {
      const label = node.attrs?.label
      text = `@${typeof label === "string" ? label : String(node.attrs?.id ?? "")}`
    }
    if (text === undefined) {
      out.push(`atom:${node.type ?? ""}`)
      key = null
      continue
    }
    if (text.length === 0) continue
    const nextKey = marks
      .map((mark) => (mark.type === "link" ? `link:${String(mark.attrs?.href)}` : mark.type))
      .toSorted()
      .join(",")
    if (key === nextKey && out.length > 0) out[out.length - 1] += text
    else out.push(`${nextKey}|${text}`)
    key = nextKey
  }
  return out
}

const sameInline = (
  parsed: ReadonlyArray<JsonNode>,
  nodes: ReadonlyArray<JsonNode>,
  writer: InlineWriter,
) => {
  const a = inlineSignature(parsed, null)
  const b = inlineSignature(nodes, writer)
  return a.length === b.length && a.every((part, index) => part === b[index])
}
