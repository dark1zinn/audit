/**
 * Pure chunking and rank fusion. No I/O here: the sync job loads sources and passes them in.
 * Sizes are character budgets; ~4 characters per token, so 2000 characters is about 500 tokens.
 */
import { sha256Hex } from "../shared/tokens.ts"

export interface Chunk {
  readonly chunk: number
  readonly text: string
  /** The block id of the doc heading the chunk's section starts at; null outside one or without an id. */
  readonly anchor: string | null
  /** That heading's text; null outside a doc section. */
  readonly heading: string | null
}

export const CHUNK_CHARS = 2000

export const splitLong = (text: string, max = CHUNK_CHARS): ReadonlyArray<string> => {
  const lines: string[] = []
  for (const line of text.split("\n")) {
    for (let at = 0; at < line.length; at += max) lines.push(line.slice(at, at + max))
    if (line === "") lines.push("")
  }
  const out: string[] = []
  let current = ""
  for (const line of lines) {
    if (current !== "" && current.length + 1 + line.length > max) {
      out.push(current)
      current = line
    } else {
      current = current === "" ? line : `${current}\n${line}`
    }
  }
  if (current.trim() !== "") out.push(current)
  return out
}

/** Chunk text with the doc section it comes from. */
interface Piece {
  readonly text: string
  readonly anchor: string | null
  readonly heading: string | null
}

/** Numbers pieces 0..n-1 and drops empties; the title is prefixed to every piece for recall. */
const numberPieces = (title: string, pieces: ReadonlyArray<Piece>): Chunk[] =>
  pieces
    .map((piece) => ({ ...piece, text: piece.text.trim() }))
    .filter((piece) => piece.text !== "")
    .map((piece, index) => ({
      chunk: index,
      text: title === "" ? piece.text : `${title}\n${piece.text}`,
      anchor: piece.anchor,
      heading: piece.heading,
    }))

/** Numbers text outside any doc section (tasks, threads, events). */
export const numberChunks = (title: string, pieces: ReadonlyArray<string>): Chunk[] =>
  numberPieces(
    title,
    pieces.map((text) => ({ text, anchor: null, heading: null })),
  )

/** Groups already-rendered blocks into sections that begin at headings. */
export interface Section {
  /** The heading's text; empty for the part before the first heading. */
  readonly heading: string
  /** The heading's block id, which `[[Doc#Heading]]` links and `doc_anchors` use; null without one. */
  readonly anchor: string | null
  readonly body: string
}

/**
 * Sections are cut at headings; a section longer than the budget is split on line boundaries.
 * Every chunk keeps its section's heading and anchor, so an answer can cite `[[Doc#Heading]]`.
 */
export const chunkSections = (title: string, sections: ReadonlyArray<Section>): Chunk[] =>
  numberPieces(
    title,
    sections.flatMap((section) =>
      splitLong([section.heading, section.body].filter((s) => s !== "").join("\n")).map((text) => ({
        text,
        anchor: section.anchor,
        heading: section.heading === "" ? null : section.heading,
      })),
    ),
  )

/** Chunks a task: title, description, then the most recent comments in one budgeted stream. */
export const chunkTask = (
  title: string,
  description: string,
  recentComments: ReadonlyArray<string>,
): Chunk[] => {
  const body = [description, ...recentComments.map((c) => `Comment: ${c}`)]
    .filter((s) => s.trim() !== "")
    .join("\n")
  const pieces = splitLong(body)
  // A task with no description or comments still has its title to index.
  return pieces.length === 0 ? numberChunks("", [title]) : numberChunks(title, pieces)
}

/** Chunks a thread: the root message followed by replies, in order. */
export const chunkThread = (title: string, root: string, replies: ReadonlyArray<string>): Chunk[] =>
  numberChunks(title, splitLong([root, ...replies].join("\n")))

/** Chunks an event: title, when/where and description. */
export const chunkEvent = (title: string, details: ReadonlyArray<string>): Chunk[] =>
  numberChunks(title, splitLong(details.filter((s) => s.trim() !== "").join("\n")))

/** Content hash used to skip unchanged chunks. Hex SHA-256 of the chunk text. */
export const contentHash = (text: string): string => sha256Hex(text)

/**
 * Reciprocal rank fusion over ranked lists (rank starts at 1). Ties are broken by key so the
 * order is deterministic. `k` is the standard damping constant.
 */
export const rrf = (
  lists: ReadonlyArray<ReadonlyArray<string>>,
  k = 60,
): ReadonlyArray<{ readonly key: string; readonly score: number }> => {
  const scores = new Map<string, number>()
  for (const list of lists) {
    list.forEach((key, index) => {
      scores.set(key, (scores.get(key) ?? 0) + 1 / (k + index + 1))
    })
  }
  return [...scores.entries()]
    .map(([key, score]) => ({ key, score }))
    .toSorted((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}
