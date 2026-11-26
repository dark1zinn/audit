/**
 * Doc compaction. A Yjs state keeps the edit history it was built from, so a long-edited doc grows
 * far beyond its content. Re-encoding the stored JSON gives a compact state with the same content.
 *
 * Each replaced state is kept as an auto version first. Docs open in a collaboration session are
 * skipped, and so are docs edited while the job runs (the stored state no longer matches what was read).
 */
import { isJsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { record } from "../trail.ts"
import { LiveDocuments } from "./live-documents.ts"
import { DocsReads, DocsStore } from "./ports.ts"

/** Docs whose stored Yjs state is larger than this are compacted. */
export const COMPACTION_THRESHOLD_BYTES = 256 * 1024

/** Daily, after the trail retention and before the doc freshness sweep. */
export const DOC_COMPACTION_CRON = "0 5 * * *"

const CompactionInput = Schema.Struct({ thresholdBytes: Schema.optional(Schema.Number) })

/** `count` is the number of docs compacted; the rest describe what was done. */
export const CompactionResult = Schema.Struct({
  count: Schema.Number,
  skipped: Schema.Number,
  bytesBefore: Schema.Number,
  bytesAfter: Schema.Number,
})

export const docsCompactJob = defineJob("docs.compact", CompactionInput)

/** Rebuilds the state of every large doc from its JSON, when that is smaller. */
export const compactDocs = Command.make("docs.compact", {
  input: CompactionInput,
  output: CompactionResult,
  authorize: () =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireCapability("workspace.settings")
    }),
  run: ({ thresholdBytes = COMPACTION_THRESHOLD_BYTES }) =>
    Effect.gen(function* () {
      const store = yield* DocsStore
      const reads = yield* DocsReads
      const live = yield* LiveDocuments
      const candidates = yield* store.listCompactionCandidates(thresholdBytes)

      let count = 0
      let skipped = 0
      let bytesBefore = 0
      let bytesAfter = 0
      for (const docId of candidates) {
        if (live.isOpen(docId)) {
          skipped++
          continue
        }
        const row = yield* reads.findDocState(docId)
        if (!row.ydoc || !isJsonNode(row.content)) continue
        const rebuilt = jsonToState(row.content)
        if (rebuilt.byteLength >= row.ydoc.byteLength) continue

        // Compare-and-set: an edit that landed since the read leaves the doc as it is.
        const replaced = yield* store.replaceYdocIfUnchanged(docId, row.ydoc, rebuilt)
        if (!replaced) {
          skipped++
          continue
        }
        yield* store.insertVersion(
          docId,
          { snapshot: row.ydoc, content: row.content },
          "auto",
          "Before compaction",
          null,
        )
        count++
        bytesBefore += row.ydoc.byteLength
        bytesAfter += rebuilt.byteLength
      }

      const result = { count, skipped, bytesBefore, bytesAfter }
      yield* record({ action: "docs.compacted", details: result })
      return result
    }),
})
