/**
 * Doc-upkeep edits aimed at one block. A finding's quote is located in the block (paragraph,
 * heading, list item, ...) holding it, by that block's stable id; approval applies the replacement
 * inside exactly that block, and only while the block is unchanged since the proposal.
 */
import { Conflict } from "@audit/domain/errors"
import { CommentId, DocId } from "@audit/domain/ids"
import { DocNode } from "@audit/domain/docs/schema"
import { BLOCK_ID_TYPES } from "@audit/editor/extensions"
import { childrenOf, isJsonNode, type JsonNode, stringAttr } from "@audit/editor/json"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { contentFingerprint, replaceDocState } from "../docs/content.ts"
import { updateDocComment } from "../docs/comments.ts"
import { DocsReads } from "../docs/ports.ts"
import { loadDoc, toNode } from "../docs/read.ts"
import { assertWritable } from "../projects/read.ts"

const ID_TYPES: ReadonlySet<string> = new Set(BLOCK_ID_TYPES)

/** Replaces the first occurrence of `quote` inside one text node. Null when it is not there. */
export const replaceFirst = (
  node: JsonNode,
  quote: string,
  replacement: string,
): JsonNode | null => {
  if (typeof node.text === "string") {
    const at = node.text.indexOf(quote)
    if (at < 0) return null
    return {
      ...node,
      text: node.text.slice(0, at) + replacement + node.text.slice(at + quote.length),
    }
  }
  const children = node.content ?? []
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (child === undefined) continue
    const updated = replaceFirst(child, quote, replacement)
    if (updated !== null) {
      return { ...node, content: children.map((item, at) => (at === index ? updated : item)) }
    }
  }
  return null
}

const blockIdOf = (node: JsonNode): string | null => {
  const id = stringAttr(node, "id")
  return id !== "" && ID_TYPES.has(node.type ?? "") ? id : null
}

/**
 * The block holding the first text node that contains `quote`, and its id: the nearest enclosing
 * block with an id. Null when the quote is not in the doc or its block has no id.
 */
export const locateQuote = (
  json: JsonNode,
  quote: string,
): { readonly blockId: string; readonly block: JsonNode } | null => {
  const walk = (node: JsonNode, owner: JsonNode | null): JsonNode | null | undefined => {
    if (typeof node.text === "string") {
      return node.text.includes(quote) ? owner : undefined
    }
    const own = blockIdOf(node) === null ? owner : node
    for (const child of childrenOf(node)) {
      const found = walk(child, own)
      if (found !== undefined) return found
    }
    return undefined
  }
  const block = walk(json, null)
  const blockId = block == null ? null : blockIdOf(block)
  return block == null || blockId === null ? null : { blockId, block }
}

/** The first block with id `blockId`. */
export const findBlock = (json: JsonNode, blockId: string): JsonNode | undefined => {
  if (blockIdOf(json) === blockId) return json
  for (const child of childrenOf(json)) {
    const found = findBlock(child, blockId)
    if (found !== undefined) return found
  }
  return undefined
}

/** `json` with the first block with id `blockId` replaced by `block`. */
const replaceBlock = (json: JsonNode, blockId: string, block: JsonNode): JsonNode => {
  let done = false
  const map = (node: JsonNode): JsonNode => {
    if (done) return node
    if (blockIdOf(node) === blockId) {
      done = true
      return block
    }
    const children = childrenOf(node)
    return children.length === 0 ? node : { ...node, content: children.map(map) }
  }
  return map(json)
}

/** The fingerprint a proposal pins its block with: equal while the block is unchanged. */
export const blockFingerprint = (block: JsonNode) => contentFingerprint(block)

const Text = Schema.String.check(Schema.isMaxLength(20_000))

/**
 * Applies an approved upkeep edit: replaces the first `quote` with `replacement` inside the block
 * `blockId`, through `replaceDocState` (one version, one `doc.ai_edit_applied` trail row naming
 * the block, live sessions updated). Answers `Conflict` when the block is gone or changed since
 * the proposal (`blockHash`), so the edit never lands anywhere else. The suggestion comment it
 * came from (`commentId`) is then resolved.
 */
export const applyUpkeepEdit = Command.make("doc.upkeep.apply", {
  input: Schema.Struct({
    docId: DocId,
    blockId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    blockHash: Schema.String,
    quote: Text.check(Schema.isMinLength(1)),
    replacement: Text,
    /** The suggestion comment the fix came from; resolved once the edit is applied. */
    commentId: Schema.optionalKey(CommentId),
  }),
  output: DocNode,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("doc.update", input.docId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("doc.upkeep.apply")
      const doc = yield* loadDoc(input.docId)
      if (doc.projectId !== null) yield* assertWritable(doc.projectId)
      const reads = yield* DocsReads
      const stored = yield* reads.findDocContent(input.docId)
      const content = stored !== undefined && isJsonNode(stored.content) ? stored.content : null
      const block = content === null ? undefined : findBlock(content, input.blockId)
      if (content === null || block === undefined) {
        return yield* new Conflict({ message: "The paragraph this edit targets was removed" })
      }
      const updated =
        blockFingerprint(block) === input.blockHash
          ? replaceFirst(block, input.quote, input.replacement)
          : null
      if (updated === null) {
        return yield* new Conflict({
          message: "The paragraph changed after this edit was proposed",
        })
      }
      yield* replaceDocState(input.docId, replaceBlock(content, input.blockId, updated), userId, {
        action: "doc.ai_edit_applied",
        details: { blockId: input.blockId },
        versionKind: "auto",
      })
      // The AI-tagged comment that suggested the fix is done with: resolved through the comment
      // command, which records it on the comment's trail. A comment deleted since is left alone.
      if (input.commentId !== undefined) {
        const target = yield* reads.findCommentTarget(input.commentId)
        if (target?.docId === input.docId) {
          yield* updateDocComment.execute({ commentId: input.commentId, resolved: true })
        }
      }
      return toNode(yield* loadDoc(input.docId))
    }),
})
