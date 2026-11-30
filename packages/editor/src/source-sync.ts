/**
 * Keeps a source-mode text and the shared Yjs document in step.
 *
 * The text is the Markdown of the doc (`base`) plus the person's edits not yet written back
 * (`pending`, a CodeMirror change set from `base`). Changes from others arrive as a new `base`:
 * they are mapped over `pending` and applied to the text, so the person's cursor and unsaved edits
 * stay where they are. The person's edits are written back after a short pause as a block diff
 * (`./source.ts`); a block someone else changed in the last `quietMs` is not rewritten until it has
 * been quiet that long (or `maxWaitMs` passed), and the diff is then computed again.
 */
import { ChangeSet, type ChangeSpec } from "@codemirror/state"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import type * as Y from "yjs"
import { FIELD, ydocToJson } from "./ydoc.ts"
import {
  applyBlockOps,
  assignBlockIds,
  diffBlocks,
  fromSource,
  RemoteEdits,
  toSource,
  ydocNode,
} from "./source.ts"

/** Line diffs above this many cells (old × new lines) fall back to one replacement. */
const MAX_LINE_CELLS = 250_000

const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? []

/** One change for the differing middle of `a` and `b`, offset by `at`. */
const middleChange = (a: string, b: string, at: number) => {
  let start = 0
  const max = Math.min(a.length, b.length)
  while (start < max && a[start] === b[start]) start++
  let end = 0
  while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return { from: at + start, to: at + a.length - end, insert: b.slice(start, b.length - end) }
}

/**
 * Changes turning `a` into `b`, as non-overlapping `{ from, to, insert }` in `a`'s positions: a
 * line diff of the part between the common prefix and suffix, each changed run of lines narrowed
 * to the characters that differ. Small, so mapping them over someone's edits keeps those edits.
 */
export const textChanges = (
  a: string,
  b: string,
): Array<{ readonly from: number; readonly to: number; readonly insert: string }> => {
  if (a === b) return []
  let start = 0
  const max = Math.min(a.length, b.length)
  while (start < max && a[start] === b[start]) start++
  // Back to a line start, so the line diff below compares whole lines.
  start = start === 0 ? 0 : a.lastIndexOf("\n", start - 1) + 1
  let end = 0
  while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const midA = a.slice(start, a.length - end)
  const midB = b.slice(start, b.length - end)
  const linesA = splitLines(midA)
  const linesB = splitLines(midB)
  if (linesA.length * linesB.length > MAX_LINE_CELLS) return [middleChange(midA, midB, start)]

  const width = linesB.length + 1
  const lengths = new Uint32Array((linesA.length + 1) * width)
  for (let i = linesA.length - 1; i >= 0; i--) {
    for (let j = linesB.length - 1; j >= 0; j--) {
      lengths[i * width + j] =
        linesA[i] === linesB[j]
          ? (lengths[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0)
    }
  }
  const changes: Array<{ from: number; to: number; insert: string }> = []
  let posA = start
  let i = 0
  let j = 0
  let runA = ""
  let runB = ""
  let runFrom = posA
  const closeRun = () => {
    if (runA !== "" || runB !== "") changes.push(middleChange(runA, runB, runFrom))
    runA = ""
    runB = ""
  }
  while (i < linesA.length || j < linesB.length) {
    const lineA = linesA[i]
    const lineB = linesB[j]
    if (lineA !== undefined && lineA === lineB) {
      closeRun()
      posA += lineA.length
      runFrom = posA
      i++
      j++
    } else if (
      lineB === undefined ||
      (lineA !== undefined &&
        (lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0))
    ) {
      runA += lineA ?? ""
      posA += (lineA ?? "").length
      i++
    } else {
      runB += lineB
      j++
    }
  }
  closeRun()
  return changes.filter((change) => change.from !== change.to || change.insert !== "")
}

const changeSet = (from: string, to: string): ChangeSet =>
  ChangeSet.of(textChanges(from, to) as ChangeSpec[], from.length)

/** What the text holds that the document does not, and whether writing it back is waiting. */
export type SourceSyncState = "saved" | "pending" | "waiting" | "invalid"

/** The text side: a CodeMirror view in the app, a string in tests. */
export interface SourceView {
  /** The current text. */
  readonly text: () => string
  /** Applies changes made by others; the view maps its selection through them. */
  readonly applyRemote: (changes: ChangeSet) => void
}

export interface SourceSyncOptions {
  readonly ydoc: Y.Doc
  readonly view: SourceView
  /** How long a block someone else changed must stay quiet before it is rewritten. */
  readonly quietMs?: number
  /** The longest the person's edits wait for a busy block. */
  readonly maxWaitMs?: number
  /** The pause after typing before the edits are written back. */
  readonly debounceMs?: number
  readonly now?: () => number
  readonly onState?: (state: SourceSyncState) => void
}

export type FlushResult = "unchanged" | "applied" | "waiting" | "invalid"

export class SourceSync {
  /** Transactions this sync writes carry this origin, so its own changes are not read back. */
  readonly origin: object = {}
  readonly #ydoc: Y.Doc
  readonly #fragment: Y.XmlFragment
  readonly #view: SourceView
  readonly #quietMs: number
  readonly #maxWaitMs: number
  readonly #debounceMs: number
  readonly #now: () => number
  readonly #onState: (state: SourceSyncState) => void
  readonly #remote: RemoteEdits
  #base: string
  #pending: ChangeSet
  #dirty = false
  #waitingSince: number | null = null
  #timer: ReturnType<typeof setTimeout> | undefined
  #destroyed = false

  constructor(options: SourceSyncOptions) {
    this.#ydoc = options.ydoc
    this.#fragment = options.ydoc.getXmlFragment(FIELD)
    this.#view = options.view
    this.#quietMs = options.quietMs ?? 2000
    this.#maxWaitMs = options.maxWaitMs ?? 10_000
    this.#debounceMs = options.debounceMs ?? 400
    this.#now = options.now ?? Date.now
    this.#onState = options.onState ?? (() => {})
    this.#remote = new RemoteEdits(this.#fragment, this.#now)
    this.#base = toSource(ydocToJson(this.#ydoc))
    this.#pending = ChangeSet.empty(this.#base.length)
    this.#fragment.observeDeep(this.#observe)
  }

  /** The text to start the view with: the doc's Markdown. */
  get text(): string {
    return this.#base
  }

  /** Whether the person has edits not yet written to the document. */
  get dirty(): boolean {
    return this.#dirty
  }

  /** Reports edits the person made to the view; they are written back after a pause. */
  local(changes: ChangeSet): void {
    if (changes.empty) return
    this.#pending = this.#pending.compose(changes)
    this.#dirty = true
    this.#onState("pending")
    this.#schedule(this.#debounceMs)
  }

  /**
   * Writes the person's edits to the document now. Unless `force`, waits (and retries later) while
   * a block the diff rewrites was changed by someone else within `quietMs`.
   */
  flush(force = false): FlushResult {
    clearTimeout(this.#timer)
    this.#timer = undefined
    if (!this.#dirty || this.#destroyed) return "unchanged"
    const text = this.#view.text()
    let next
    try {
      next = fromSource(text)
    } catch {
      this.#onState("invalid")
      return "invalid"
    }
    const current = ydocNode(this.#ydoc)
    const base: ProseMirrorNode[] = []
    current.forEach((child) => base.push(child))
    const blocks: ProseMirrorNode[] = []
    next.forEach((child) => blocks.push(child))
    const ops = diffBlocks(base, blocks)
    const now = this.#now()
    const busy = this.#remote.latest(ops)
    if (!force && busy !== null && now - busy < this.#quietMs) {
      this.#waitingSince ??= now
      if (now - this.#waitingSince < this.#maxWaitMs) {
        this.#onState("waiting")
        this.#schedule(Math.min(busy + this.#quietMs - now, this.#maxWaitMs))
        return "waiting"
      }
    }
    this.#waitingSince = null
    this.#dirty = false
    // The text in the dialect's own form: the person's way of writing it (`*` bullets, `_` italics)
    // stays in the view as a pending change on top of it.
    const canonical = toSource(next.toJSON())
    if (ops.some((op) => op.kind !== "keep")) {
      applyBlockOps(this.#fragment, assignBlockIds(base, next, ops), ops, this.origin)
    }
    this.#rebase(canonical, changeSet(canonical, text))
    this.#onState("saved")
    return "applied"
  }

  /** Stops listening; unsaved edits are written first. */
  destroy(): void {
    this.flush(true)
    this.#destroyed = true
    clearTimeout(this.#timer)
    this.#fragment.unobserveDeep(this.#observe)
  }

  #schedule(delay: number) {
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.flush(), Math.max(delay, 0))
  }

  readonly #observe = (
    events: Array<Y.YEvent<Y.AbstractType<unknown>>>,
    transaction: Y.Transaction,
  ) => {
    if (transaction.origin === this.origin) return
    this.#remote.record(events, transaction)
    this.#rebase(this.#base, this.#pending)
  }

  /**
   * Moves the text onto the document's current Markdown: `pending` (from `base`) are the person's
   * edits; the document's changes since `base` are mapped over them and applied to the view.
   */
  #rebase(base: string, pending: ChangeSet) {
    const next = toSource(ydocToJson(this.#ydoc))
    const theirs = changeSet(base, next)
    if (!theirs.empty) this.#view.applyRemote(theirs.map(pending))
    this.#pending = pending.map(theirs, true)
    this.#base = next
  }
}
