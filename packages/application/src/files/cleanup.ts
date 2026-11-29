/**
 * Orphan cleanup: files whose parent was deleted, or that stayed unreferenced for the retention
 * window, are purged (row and blobs). Runs as the system actor from the daily job.
 */
import { defineJob } from "../shared/jobs.ts"
import { BlobStore } from "../shared/blob-store.ts"
import { Effect, Schema } from "effect"
import { markOrphanedFiles, purgeFile } from "./commands.ts"
import { FileStore } from "./ports.ts"

const DAY_MS = 24 * 60 * 60 * 1000
export const ORPHAN_RETENTION_DAYS = 7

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

/** Marks newly orphaned files, then purges those unreferenced past the retention window. */
export const cleanupOrphanedFiles = Effect.gen(function* () {
  const store = yield* FileStore
  yield* markOrphanedFiles.execute({})
  const cutoff = new Date(Date.now() - ORPHAN_RETENTION_DAYS * DAY_MS)
  const due = yield* store.listUnreferencedBefore(cutoff)
  let purged = 0
  for (const id of due) {
    // Not found: its parent came back (or it went) since the list was read; it is left alone.
    const removed = yield* purgeFile
      .execute({ fileId: id })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    if (removed === null) continue
    yield* deleteBlob(removed.storageKey)
    if (removed.thumbnailKey !== null) yield* deleteBlob(removed.thumbnailKey)
    purged += 1
  }
  return { purged }
})

export const orphanCleanupJob = defineJob("files.cleanup", Schema.Struct({}))
