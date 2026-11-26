import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { NotFound } from "@audit/domain/errors"
import type { FileLimits } from "@audit/domain/files/schema"
import type { FileId } from "@audit/domain/ids"
import { defaultWorkspaceSettings, type WorkspaceSettings } from "@audit/domain/identity/schema"
import { BlobStore } from "../shared/blob-store.ts"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { FileReads } from "./ports.ts"

const MEGABYTE = 1024 * 1024
const GIGABYTE = 1024 * MEGABYTE

/** Upload limit and storage quota from the workspace settings, plus what is stored so far. */
export const fileLimits = Effect.gen(function* () {
  const reads = yield* FileReads
  const stored = yield* reads.findWorkspaceSettings()
  const settings: WorkspaceSettings = {
    ...defaultWorkspaceSettings,
    ...(stored as Partial<WorkspaceSettings> | undefined),
  }
  const usedBytes = yield* reads.sumStoredBytes()
  const limits: FileLimits = {
    uploadLimitBytes: settings.uploadLimitMb * MEGABYTE,
    quotaBytes: settings.storageQuotaGb * GIGABYTE,
    usedBytes,
  }
  return limits
})

export interface OpenedFile {
  readonly body: Blob
  readonly mime: string
  readonly name: string
}

/**
 * Opens a file (or its thumbnail) for download after the access check on the file itself
 * (`file.read`, which resolves through its parent). The workspace's current logo has no parent and
 * is readable by every active member instead. Invisible, deleted and unreferenced files are not
 * found.
 */
export const openFile = (fileId: FileId, variant: "original" | "thumbnail") =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const reads = yield* FileReads
    const blobs = yield* BlobStore
    const userId = actorUserId(yield* CurrentActor)
    const memberReadsLogo =
      userId !== null &&
      (yield* reads.isWorkspaceLogo(fileId)) &&
      (yield* authz.workspaceRole(userId)) !== null
    if (!memberReadsLogo) yield* authz.requireOn("file.read", fileId)
    const row = yield* reads.findDownload(fileId)
    const key =
      row === undefined ? null : variant === "thumbnail" ? row.thumbnailKey : row.storageKey
    if (row === undefined || key === null) {
      return yield* new NotFound({ entity: "file", id: fileId })
    }
    const body = yield* blobs.get(key).pipe(Effect.orDie)
    if (body === null) return yield* new NotFound({ entity: "file", id: fileId })
    const opened: OpenedFile =
      variant === "thumbnail"
        ? { body, mime: "image/webp", name: row.name }
        : { body, mime: row.mime, name: row.name }
    return opened
  })
