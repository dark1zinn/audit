/**
 * Doc review freshness. A doc is due for review once `reviewEveryDays` have passed since it was
 * last verified (or created). Its owner is notified at most once per review interval.
 */
import type { EntityId } from "@audit/domain/ids"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { notify } from "../notifications/notify.ts"
import { DocsStore } from "./ports.ts"

export const docFreshness = Command.make("docs.freshness", {
  input: Schema.Struct({}),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: () =>
    Effect.gen(function* () {
      const store = yield* DocsStore
      const now = new Date()
      const rows = yield* store.listReviewDue(now)
      for (const row of rows) {
        if (row.ownerUserId === null) continue
        yield* notify({
          userId: row.ownerUserId,
          kind: "doc_review_due",
          entityId: row.id as EntityId,
          projectId: row.projectId,
          actorId: null,
          payload: { title: row.title, docId: row.id },
          groupKey: `doc_review:${row.id}:${row.reviewNotifiedAt ?? "first"}`,
        })
        yield* store.markReviewNotified(row.id, now)
      }
    }),
})

export const docFreshnessJob = defineJob("docs.freshness", Schema.Struct({}))
