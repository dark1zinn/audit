import { ReindexResult, ReindexStatus } from "@audit/domain/search/schema"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { defineJob, Jobs } from "../shared/jobs.ts"
import { record } from "../trail.ts"
import { SearchReads, SearchStore } from "./ports.ts"
import { channelSearchText, eventSearchText, projectSearchText, taskSearchText } from "./text.ts"

const Reindexed = Schema.Struct({ updated: Schema.Number })

/**
 * Recomputes `entities.search_text` for every indexed entity from its source table. Writing the
 * column fires the search trigger, so the tsvector also follows the current text-search config.
 */
export const reindexSearch = Command.make("search.reindex", {
  input: Schema.Struct({}),
  output: Reindexed,
  authorize: () =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireCapability("workspace.settings")
    }),
  run: () =>
    Effect.gen(function* () {
      const store = yield* SearchStore
      const sources = yield* store.listIndexSources()
      const rows: Array<{ id: string; searchText: string }> = []
      for (const task of sources.tasks) {
        rows.push({
          id: task.id,
          searchText: taskSearchText(`${task.key}-${task.number}`, task.description),
        })
      }
      for (const project of sources.projects) {
        rows.push({ id: project.id, searchText: projectSearchText(project.key, project.name) })
      }
      for (const channel of sources.channels) {
        rows.push({ id: channel.id, searchText: channelSearchText(channel.name, channel.topic) })
      }
      for (const event of sources.events) {
        rows.push({
          id: event.id,
          searchText: eventSearchText(event.description, event.location),
        })
      }
      for (const message of sources.messages)
        rows.push({ id: message.id, searchText: message.bodyText })
      for (const comment of sources.comments)
        rows.push({ id: comment.id, searchText: comment.bodyText })
      for (const doc of sources.docs) rows.push({ id: doc.id, searchText: doc.contentText })

      yield* Effect.forEach(rows, (row) => store.updateSearchText(row.id, row.searchText), {
        concurrency: 8,
        discard: true,
      })
      yield* record({ action: "search.reindexed", details: { updated: rows.length } })
      return { updated: rows.length }
    }),
})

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
