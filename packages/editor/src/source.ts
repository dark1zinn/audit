/**
 * Source mode: a doc edited as Markdown, written back to the shared Yjs document as a block-level
 * structural diff.
 *
 * The text is the lossless dialect (see `docs/user/markdown.md`): it is the only form that gives
 * back exactly the same document, ids included, so a block nobody touched in source mode stays
 * byte-for-byte what it was. Portable Markdown would drop wikilink, mention and block ids on the way
 * back. The editor hides the `<!--audit:…-->` comments that carry those ids.
 */
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { updateYFragment } from "@tiptap/y-tiptap"
import * as Y from "yjs"
import { BLOCK_ID_TYPES, newBlockId } from "./extensions.ts"
import { type JsonNode, isJsonNode } from "./json.ts"
import { jsonToMarkdown, markdownToJson } from "./markdown.ts"
import { sanitizeRichDoc } from "./sanitize.ts"
import { schema } from "./schema.ts"
import { ydocToJson } from "./ydoc.ts"

/** The source-mode text of a document. */
export const toSource = (doc: JsonNode): string => jsonToMarkdown(doc, { mode: "lossless" })

/**
 * The document a source-mode text describes, in ProseMirror's normal form and checked the way the
 * server checks a stored doc. Throws when the text gives a document the server would refuse.
 */
export const fromSource = (markdown: string): ProseMirrorNode => {
  const node = schema.nodeFromJSON(sanitizeRichDoc(markdownToJson(markdown), "doc"))
  node.check()
  return node
}

/** The document a Yjs document holds, in ProseMirror's normal form. */
export const ydocNode = (ydoc: Y.Doc): ProseMirrorNode => schema.nodeFromJSON(ydocToJson(ydoc))

/**
 * One step of a top-level block diff. `from` indexes the old blocks, `to` the new ones. `update`
 * pairs an old block with a changed new block of the same type (and id), so the block is edited
 * in place and concurrent edits inside it merge; `delete` and `insert` replace whole blocks.
 */
export type BlockOp =
  | { readonly kind: "keep"; readonly from: number; readonly to: number }
  | { readonly kind: "update"; readonly from: number; readonly to: number }
  | { readonly kind: "delete"; readonly from: number }
  | { readonly kind: "insert"; readonly to: number }

/** Largest middle section (old × new blocks) matched block by block; larger ones are replaced. */
const MAX_LCS_CELLS = 250_000

const idOf = (node: ProseMirrorNode): string | null => {
  const id: unknown = node.attrs.id
  return typeof id === "string" ? id : null
}

/** Same type, and the ids do not disagree (a block without an id may take or keep one). */
const pairable = (from: ProseMirrorNode, to: ProseMirrorNode) => {
  if (from.type !== to.type) return false
  const a = idOf(from)
  const b = idOf(to)
  return a === null || b === null || a === b
}

/** Indices of a longest common subsequence of `a` and `b`, as `[i, j]` pairs in order. */
const commonBlocks = (
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): ReadonlyArray<readonly [number, number]> => {
  if (a.length === 0 || b.length === 0 || a.length * b.length > MAX_LCS_CELLS) return []
  const width = b.length + 1
  const lengths = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i * width + j] =
        a[i] === b[j]
          ? (lengths[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0)
    }
  }
  const pairs: Array<readonly [number, number]> = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      pairs.push([i, j])
      i++
      j++
    } else if ((lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0)) i++
    else j++
  }
  return pairs
}

/** Ops for one run of removed old blocks and added new ones between two kept blocks. */
const pairGap = (
  base: ReadonlyArray<ProseMirrorNode>,
  next: ReadonlyArray<ProseMirrorNode>,
  removed: ReadonlyArray<number>,
  added: ReadonlyArray<number>,
): BlockOp[] => {
  const ops: BlockOp[] = []
  let i = 0
  let j = 0
  while (i < removed.length && j < added.length) {
    const from = removed[i] ?? 0
    const to = added[j] ?? 0
    const old = base[from]
    const fresh = next[to]
    if (old === undefined || fresh === undefined) break
    if (pairable(old, fresh)) {
      ops.push({ kind: "update", from, to })
      i++
      j++
      continue
    }
    // The new block is a later old block (same id): the blocks before that one were removed.
    const id = idOf(fresh)
    if (id !== null && removed.slice(i + 1).some((k) => base[k] && idOf(base[k]) === id)) {
      ops.push({ kind: "delete", from })
      i++
      continue
    }
    ops.push({ kind: "insert", to })
    j++
  }
  for (; i < removed.length; i++) ops.push({ kind: "delete", from: removed[i] ?? 0 })
  for (; j < added.length; j++) ops.push({ kind: "insert", to: added[j] ?? 0 })
  return ops
}

/**
 * The top-level block diff from `base` to `next`: unchanged blocks are kept (common prefix,
 * common suffix, then a longest common subsequence of the rest), and in each gap between kept
 * blocks the removed and added blocks are paired into updates where they have the same type and
 * id. Ops come in document order.
 */
export const diffBlocks = (
  base: ReadonlyArray<ProseMirrorNode>,
  next: ReadonlyArray<ProseMirrorNode>,
): BlockOp[] => {
  let start = 0
  while (
    start < base.length &&
    start < next.length &&
    (base[start] as ProseMirrorNode).eq(next[start] as ProseMirrorNode)
  ) {
    start++
  }
  let end = 0
  while (
    end < base.length - start &&
    end < next.length - start &&
    (base[base.length - 1 - end] as ProseMirrorNode).eq(
      next[next.length - 1 - end] as ProseMirrorNode,
    )
  ) {
    end++
  }
  const middleBase = base.slice(start, base.length - end)
  const middleNext = next.slice(start, next.length - end)
  // Blocks compare by their normalised JSON.
  const anchors = commonBlocks(
    middleBase.map((node) => JSON.stringify(node.toJSON())),
    middleNext.map((node) => JSON.stringify(node.toJSON())),
  )

  const ops: BlockOp[] = []
  for (let k = 0; k < start; k++) ops.push({ kind: "keep", from: k, to: k })
  let i = start
  let j = start
  for (const [a, b] of [...anchors, [middleBase.length, middleNext.length] as const]) {
    const removed: number[] = []
    const added: number[] = []
    for (; i < start + a; i++) removed.push(i)
    for (; j < start + b; j++) added.push(j)
    ops.push(...pairGap(base, next, removed, added))
    if (a < middleBase.length) {
      ops.push({ kind: "keep", from: i, to: j })
      i++
      j++
    }
  }
  for (let k = 0; k < end; k++) {
    ops.push({ kind: "keep", from: base.length - end + k, to: next.length - end + k })
  }
  return ops
}

const ID_TYPES: ReadonlySet<string> = new Set(BLOCK_ID_TYPES)

/**
 * `next` with ids for the blocks source mode wrote, as the editor's `BlockId` gives them: a changed
 * block keeps the id of the block it updates when its text lost it, and every block in a changed
 * or new block without an id, or with an id another block already holds, gets a fresh one. Kept
 * blocks are left alone and own their ids.
 */
export const assignBlockIds = (
  base: ReadonlyArray<ProseMirrorNode>,
  next: ProseMirrorNode,
  ops: ReadonlyArray<BlockOp>,
  generate: () => string = newBlockId,
): ProseMirrorNode => {
  const blocks: JsonNode[] = []
  next.forEach((child) => blocks.push(child.toJSON() as JsonNode))
  const taken = new Set<string>()
  const collect = (node: JsonNode) => {
    const id = node.attrs?.id
    if (typeof id === "string" && node.type !== undefined && ID_TYPES.has(node.type)) taken.add(id)
    for (const child of node.content ?? []) if (isJsonNode(child)) collect(child)
  }
  for (const op of ops) if (op.kind === "keep") collect(blocks[op.to] ?? {})

  const fill = (node: JsonNode, inherited: string | null): JsonNode => {
    let attrs = node.attrs
    if (node.type !== undefined && ID_TYPES.has(node.type)) {
      const own = typeof attrs?.id === "string" ? attrs.id : inherited
      const id = own === null || taken.has(own) ? generate() : own
      taken.add(id)
      attrs = { ...attrs, id }
    }
    const content = node.content?.map((child) => (isJsonNode(child) ? fill(child, null) : child))
    return { ...node, ...(attrs === undefined ? {} : { attrs }), ...(content ? { content } : {}) }
  }
  // Updated blocks claim their ids before new ones, so a pasted copy of a block never takes the
  // id from the block it copies.
  for (const op of ops) {
    if (op.kind !== "update") continue
    const old = base[op.from]
    blocks[op.to] = fill(blocks[op.to] ?? {}, old === undefined ? null : idOf(old))
  }
  for (const op of ops) {
    if (op.kind === "insert") blocks[op.to] = fill(blocks[op.to] ?? {}, null)
  }
  return schema.nodeFromJSON({ ...next.toJSON(), content: blocks })
}

/**
 * Applies a block diff to the fragment in one transaction tagged `origin`. Updated blocks go
 * through `updateYFragment`, so only the changed attributes and characters inside them are
 * written; kept blocks are not touched at all.
 */
export const applyBlockOps = (
  fragment: Y.XmlFragment,
  next: ProseMirrorNode,
  ops: ReadonlyArray<BlockOp>,
  origin: unknown,
): void => {
  const ydoc = fragment.doc
  if (ydoc === null) throw new Error("the fragment is not part of a document")
  const children = fragment.toArray()
  const elements: number[] = []
  children.forEach((child, index) => {
    if (child instanceof Y.XmlElement) elements.push(index)
  })
  const meta = { mapping: new Map(), isOMark: new Map() }
  // The position each op works at, computed before any change: ops then run from the end, so
  // earlier positions stay valid.
  let after = 0
  const placed = ops.map((op) => {
    if (op.kind === "insert") return { op, at: after }
    const at = elements[op.from]
    if (at === undefined) throw new Error("the document changed under the diff")
    after = at + 1
    return { op, at }
  })
  ydoc.transact(() => {
    for (const { op, at } of placed.toReversed()) {
      if (op.kind === "keep") continue
      if (op.kind === "delete") {
        fragment.delete(at, 1)
        continue
      }
      const block = next.child(op.to)
      if (op.kind === "update") {
        const element = fragment.get(at)
        if (element instanceof Y.XmlElement && element.nodeName === block.type.name) {
          updateYFragment(ydoc, element, block, meta)
          continue
        }
        fragment.delete(at, 1)
      }
      const element = new Y.XmlElement(block.type.name)
      fragment.insert(at, [element])
      updateYFragment(ydoc, element, block, meta)
    }
  }, origin)
}

/**
 * The top-level block (direct child of `fragment`) a Yjs type belongs to, or `null` for the
 * fragment itself and types outside it.
 */
const blockOf = (fragment: Y.XmlFragment, type: Y.AbstractType<unknown>) => {
  let current: Y.AbstractType<unknown> | null = type
  while (current !== null && current.parent !== fragment) current = current.parent
  return current
}

/**
 * When each top-level block was last changed by someone else (a transaction that did not start
 * on this client). Source mode waits for such a block to be quiet before rewriting it.
 */
export class RemoteEdits {
  readonly #fragment: Y.XmlFragment
  readonly #now: () => number
  readonly #last = new WeakMap<object, number>()

  constructor(fragment: Y.XmlFragment, now: () => number = Date.now) {
    this.#fragment = fragment
    this.#now = now
  }

  /** Records the blocks a transaction's events touched; call from an `observeDeep` handler. */
  record(events: ReadonlyArray<Y.YEvent<Y.AbstractType<unknown>>>, transaction: Y.Transaction) {
    if (transaction.local) return
    const at = this.#now()
    for (const event of events) {
      if (event.target === this.#fragment) {
        for (const item of event.changes.added) {
          for (const content of item.content.getContent()) {
            if (content instanceof Y.AbstractType) this.#last.set(content, at)
          }
        }
        continue
      }
      const block = blockOf(this.#fragment, event.target)
      if (block !== null) this.#last.set(block, at)
    }
  }

  /** The latest time someone else changed one of the old blocks the ops update or delete. */
  latest(ops: ReadonlyArray<BlockOp>): number | null {
    const elements = this.#fragment.toArray().filter((child) => child instanceof Y.XmlElement)
    let latest: number | null = null
    for (const op of ops) {
      if (op.kind !== "update" && op.kind !== "delete") continue
      const element = elements[op.from]
      const at = element === undefined ? undefined : this.#last.get(element)
      if (at !== undefined && (latest === null || at > latest)) latest = at
    }
    return latest
  }
}
