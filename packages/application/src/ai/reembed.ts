/**
 * Re-embedding after an embedding model or dimension change: every vector is dropped, the vector
 * column is retyped to the new dimension, and each indexable entity is re-synced. Chunk text is
 * rebuilt by the sync, so full-text retrieval keeps working while vectors are back-filled.
 */
import { defineJob, Jobs } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { record } from "../trail.ts"
import { currentEmbeddingModel } from "./embeddings.ts"
import { AiIndexStore } from "./ports.ts"
import { INDEXABLE_TYPES } from "./sources.ts"
import { embeddingSyncJob } from "./sync.ts"

export const reembedJob = defineJob("ai.reembed", Schema.Struct({}))

/** Vector dimensions the column may take; the HNSW index caps at 4000. */
const MAX_DIMENSIONS = 4000

export const reembedAll = Command.make("ai.reembed.run", {
  input: Schema.Struct({}),
  output: Schema.Struct({ queued: Schema.Number }),
  authorize: () => Effect.void,
  run: () =>
    Effect.gen(function* () {
      const store = yield* AiIndexStore
      const jobs = yield* Jobs
      const model = yield* currentEmbeddingModel
      const dims = model?.dimensions ?? null
      if (dims !== null && (!Number.isInteger(dims) || dims < 1 || dims > MAX_DIMENSIONS)) {
        return yield* Effect.die(new Error(`unsupported embedding dimensions: ${dims}`))
      }

      yield* store.deleteAllEmbeddings
      // Dimension is validated above, so the adapter may splice it into the type name.
      if (dims !== null) yield* store.setVectorDimensions(dims)

      const entities = yield* store.listLiveEntityIds(INDEXABLE_TYPES)
      for (const entityId of entities) {
        yield* jobs.enqueue(embeddingSyncJob, { entityId })
      }
      yield* record({ action: "ai.reembedded", details: { count: entities.length } })
      return { queued: entities.length }
    }),
})
