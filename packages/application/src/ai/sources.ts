/**
 * Loads the text of one indexable entity and turns it into chunks. Reads only; the sync command
 * writes. Replies are never indexed on their own: their thread root carries them.
 */
import { childrenOf, isJsonNode, stringAttr } from "@audit/editor/json"
import { jsonToText } from "@audit/editor/text"
import { Effect } from "effect"
import {
  type Chunk,
  chunkEvent,
  chunkSections,
  chunkTask,
  chunkThread,
  type Section,
} from "./chunk.ts"
import { AiIndexStore } from "./ports.ts"

export const INDEXABLE_TYPES = ["doc", "task", "message", "event"] as const

/** Top-level blocks of a rich-text document; a heading starts a new section, named by its id. */
const docSections = (root: unknown): ReadonlyArray<Section> => {
  if (!isJsonNode(root)) return []
  const sections: { heading: string; anchor: string | null; body: string[] }[] = [
    { heading: "", anchor: null, body: [] },
  ]
  for (const node of childrenOf(root)) {
    const text = jsonToText(node)
    if (node.type === "heading") {
      const id = stringAttr(node, "id")
      sections.push({ heading: text, anchor: id === "" ? null : id, body: [] })
    } else sections.at(-1)?.body.push(text)
  }
  return sections.map((s) => ({ heading: s.heading, anchor: s.anchor, body: s.body.join("\n") }))
}

/** Rich text stored as JSON to plain text; anything that is not a node reads as empty. */
const richText = (value: unknown): string => (isJsonNode(value) ? jsonToText(value) : "")

export interface LoadedChunks {
  readonly type: string
  readonly chunks: ReadonlyArray<Chunk>
}

/** Loads the entity and its chunks. `null` when the entity is gone or not indexable. */
export const loadChunks = (
  entityId: string,
): Effect.Effect<LoadedChunks | null, never, AiIndexStore> =>
  Effect.gen(function* () {
    const store = yield* AiIndexStore
    const entity = yield* store.findIndexedEntity(entityId)
    if (entity === undefined || entity.deletedAt !== null) return null
    const title = entity.title

    if (entity.type === "doc") {
      const doc = yield* store.findDocContent(entityId)
      if (doc === undefined) return null
      return { type: "doc", chunks: chunkSections(title, docSections(doc.content)) }
    }

    if (entity.type === "task") {
      const task = yield* store.findTaskDescription(entityId)
      if (task === undefined) return null
      const comments = yield* store.listRecentTaskComments(entityId)
      return {
        type: "task",
        chunks: chunkTask(title, richText(task.description), comments.toReversed()),
      }
    }

    if (entity.type === "message") {
      const root = yield* store.findMessageSource(entityId)
      if (root === undefined || root.threadRootId !== null) return null
      if (root.deletedAt !== null) return { type: "message", chunks: [] }
      const replies = yield* store.listThreadReplies(entityId)
      return { type: "message", chunks: chunkThread(title, root.bodyText, replies) }
    }

    if (entity.type === "event") {
      const event = yield* store.findEventSource(entityId)
      if (event === undefined) return null
      return {
        type: "event",
        chunks: chunkEvent(title, [event.location, richText(event.description)]),
      }
    }

    return null
  })
