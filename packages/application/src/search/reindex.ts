import { ReindexResult, ReindexStatus } from "@audit/domain/search/schema"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { defineJob, Jobs } from "../shared/jobs.ts"
import { Transactions } from "../shared/transactions.ts"
import { record } from "../trail.ts"
import { INDEX_SOURCE_KINDS, type IndexSource, SearchReads, SearchStore } from "./ports.ts"
import { channelSearchText, eventSearchText, projectSearchText, taskSearchText } from "./text.ts"

const Reindexed = Schema.Struct({ updated: Schema.Number })

/** Entities rewritten per transaction; each batch holds its row locks only until it commits. */
export const REINDEX_BATCH_SIZE = 500

const requireSettings = Effect.gen(function* () {
  const authz = yield* Authz
  yield* authz.requireCapability("workspace.settings")
})

const searchText = (source: IndexSource): string => {
  switch (source.kind) {
    case "task":
      return taskSearchText(`${source.key}-${source.number}`, source.description)
    case "project":
      return projectSearchText(source.key, source.name)
    case "channel":
      return channelSearchText(source.name, source.topic)
    case "event":
      return eventSearchText(source.description, source.location)
    case "message":
    case "comment":
      return source.bodyText
    case "doc":
      return source.contentText
  }
}

/** Records a finished reindex; its own short transaction, after every batch committed. */
const recordReindex = Command.make("search.reindex", {
  input: Reindexed,
  output: Reindexed,
  authorize: () => requireSettings,
  run: (input) =>
    Effect.gen(function* () {
      yield* record({ action: "search.reindexed", details: { updated: input.updated } })
      return input
    }),
})

/**
 * Recomputes `entities.search_text` for every indexed entity from its source table, `batchSize`
 * entities per transaction in id order. Writing the column fires the search trigger, so the
 * tsvector also follows the current text-search config.
 */
export const reindexSearchInBatches = (batchSize: number) =>
  Effect.gen(function* () {
    yield* requireSettings
    const store = yield* SearchStore
    const transactions = yield* Transactions
    let updated = 0
    for (const kind of INDEX_SOURCE_KINDS) {
      let afterId: string | null = null
      while (true) {
        const batch: ReadonlyArray<IndexSource> = yield* transactions.withTransaction(
          Effect.gen(function* () {
            const sources = yield* store.listIndexSources(kind, afterId, batchSize)
            for (const source of sources) {
              yield* store.updateSearchText(source.id, searchText(source))
            }
            return sources
          }),
        )
        updated += batch.length
        if (batch.length < batchSize) break
        afterId = batch.at(-1)!.id
      }
    }
    return yield* recordReindex.execute({ updated })
  })

export const reindexSearch = reindexSearchInBatches(REINDEX_BATCH_SIZE)

/** The reindex runs in the background; the request command only queues it. */
export const reindexJob = defineJob("search.reindex", Schema.Struct({}))

/** Queues one reindex; a second request while one is waiting is absorbed by the singleton key. */
export const requestReindex = Command.make("search.reindex.request", {
  input: Schema.Struct({}),
  output: ReindexResult,
  authorize: () =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireCapability("workspace.settings")
    }),
  run: () =>
    Effect.gen(function* () {
      const jobs = yield* Jobs
      yield* record({ action: "search.reindex_requested" })
      yield* jobs.enqueue(reindexJob, {}, { singletonKey: "search.reindex" })
      return { queued: true as const }
    }),
})

/**
 * The latest request and completion, read from the trail. Queued until a completion recorded after
 * the latest request exists.
 */
export const reindexStatus = Effect.gen(function* () {
  const authz = yield* Authz
  yield* authz.requireCapability("workspace.settings")
  const reads = yield* SearchReads
  const requested = yield* reads.findLatestTrailMark("search.reindex_requested")
  const done = yield* reads.findLatestTrailMark("search.reindexed")
  if (requested === undefined) {
    const idle: ReindexStatus = {
      state: "idle",
      requestedAt: null,
      completedAt: null,
      updated: null,
    }
    return idle
  }
  if (done !== undefined && done.seq > requested.seq) {
    const finished: ReindexStatus = {
      state: "done",
      requestedAt: requested.at,
      completedAt: done.at,
      updated: done.updated,
    }
    return finished
  }
  const queued: ReindexStatus = {
    state: "queued",
    requestedAt: requested.at,
    completedAt: null,
    updated: null,
  }
  return queued
})
