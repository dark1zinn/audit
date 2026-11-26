/**
 * Retention jobs.
 *
 * - Trail: entries older than `trailRetentionDays` are deleted. Only the retention role may delete
 *   trail rows (the append-only trigger enforces it), so the command switches role for that one
 *   statement and then records the purge as the normal role. Verification accepts a purged start
 *   only where `trail_anchor` records the cut, which `trail_purge` writes.
 * - Soft-deleted entities: an entity deleted more than `softDeleteRetentionDays` ago is removed
 *   with its type row and dependents (foreign keys cascade from `entities`). Its whole tree is
 *   removed only when every row under it is past the window, so a live or recent row keeps its
 *   ancestors. The rows and the trail entry commit in one transaction; blobs of purged files are
 *   deleted after the commit. Trail rows stay.
 */
import { CurrentActor } from "@audit/domain/actor"
import { Forbidden } from "@audit/domain/errors"
import { defaultWorkspaceSettings, type WorkspaceSettings } from "@audit/domain/identity/schema"
import { BlobStore } from "../shared/blob-store.ts"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { record } from "../trail.ts"
import { AdminReads, AdminStore } from "./ports.ts"

const DAY_MS = 24 * 60 * 60 * 1000

const requireSystem = (action: string) =>
  Effect.gen(function* () {
    const actor = yield* CurrentActor
    if (actor._tag !== "system") {
      return yield* new Forbidden({ action, message: "Only background jobs can do this" })
    }
  })

const loadSettings = Effect.gen(function* () {
  const reads = yield* AdminReads
  const row = yield* reads.findWorkspace()
  const settings: WorkspaceSettings = {
    ...defaultWorkspaceSettings,
    ...(row?.settings as Partial<WorkspaceSettings> | undefined),
  }
  return settings
})

export const purgeTrail = Command.make("trail.retention", {
  input: Schema.Struct({}),
  output: Schema.Struct({ purged: Schema.Number }),
  authorize: () => requireSystem("trail.retention"),
  run: () =>
    Effect.gen(function* () {
      const store = yield* AdminStore
      const settings = yield* loadSettings
      const cutoff = new Date(Date.now() - settings.trailRetentionDays * DAY_MS)

      const purged = yield* store.purgeTrail(settings.trailRetentionDays)
      if (purged > 0) {
        yield* record({
          action: "trail.purged",
          details: { count: purged, cutoff: cutoff.toISOString() },
        })
      }
      return { purged }
    }),
})

export const trailRetentionJob = defineJob("trail.retention", Schema.Struct({}))

const deleteBlob = (key: string) =>
  Effect.gen(function* () {
    const blobs = yield* BlobStore
    yield* blobs
      .delete(key)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not delete a purged file's blob", { key, error }),
        ),
      )
  })

/**
 * Deletes entities soft-deleted past the retention window and records the purge, in one
 * transaction; returns the blob keys of the purged files so they are deleted after the commit.
 *
 * The `tree` CTE walks each expired entity's descendants along the links that cascade into it
 * (parent, project, comment target and replies, doc and message threads, recurrence, board). A
 * root is blocked when any row under it is live or still inside the window. The rest are deleted
 * in one statement; the cascades remove type rows and dependents in the same statement.
 */
export const purgeSoftDeletedRows = Command.make("softdelete.retention", {
  input: Schema.Struct({}),
  output: Schema.Struct({ purged: Schema.Number, blobKeys: Schema.Array(Schema.String) }),
  authorize: () => requireSystem("softdelete.retention"),
  run: () =>
    Effect.gen(function* () {
      const store = yield* AdminStore
      const settings = yield* loadSettings
      const cutoff = new Date(Date.now() - (settings.softDeleteRetentionDays ?? 30) * DAY_MS)

      const rows = yield* store.purgeSoftDeleted(cutoff)

      const byType: Record<string, number> = {}
      const blobKeys: Array<string> = []
      for (const row of rows) {
        if (row.kind === "entity" && row.label !== null) {
          byType[row.label] = (byType[row.label] ?? 0) + 1
        } else {
          if (row.storageKey !== null) blobKeys.push(row.storageKey)
          if (row.thumbnailKey !== null) blobKeys.push(row.thumbnailKey)
        }
      }

      const purged = Object.values(byType).reduce((total, count) => total + count, 0)
      if (purged > 0) {
        yield* record({
          action: "entities.purged",
          details: { count: purged, byType, cutoff: cutoff.toISOString() },
        })
      }
      return { purged, blobKeys }
    }),
})

/** Purges expired soft-deleted entities, then deletes their blobs; runs as the system from the job. */
export const purgeSoftDeleted = Effect.gen(function* () {
  const { purged, blobKeys } = yield* purgeSoftDeletedRows.execute({})
  for (const key of blobKeys) yield* deleteBlob(key)
  return { purged }
})

export const softDeleteRetentionJob = defineJob("softdelete.retention", Schema.Struct({}))
