import { CurrentActor } from "@audit/domain/actor"
import { Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import { FileRef } from "@audit/domain/files/schema"
import { EntityId, FileId } from "@audit/domain/ids"
import { BlobStore } from "../shared/blob-store.ts"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { createEntity, softDeleteEntity } from "../entities.ts"
import { record } from "../trail.ts"
import { cleanFileName } from "./media.ts"
import { FileStore, MediaProcessor } from "./ports.ts"
import { assertWritable } from "../projects/read.ts"
import { fileLimits } from "./queries.ts"
import { newId } from "../shared/ids.ts"

const MEGABYTE = 1024 * 1024

/** The entity row a file hangs off (its access parent). Missing or deleted parents are not found. */
const parentRow = (id: EntityId) =>
  Effect.gen(function* () {
    const store = yield* FileStore
    const row = yield* store.findParent(id)
    if (row === undefined || row.deletedAt !== null) {
      return yield* new NotFound({ entity: "entity", id })
    }
    return row
  })

const requireSystem = (action: string) =>
  Effect.gen(function* () {
    const actor = yield* CurrentActor
    if (actor._tag !== "system") {
      return yield* new Forbidden({ action, message: "Only background jobs can do this" })
    }
  })

const quotaFull = () =>
  new ValidationError({ message: "The workspace storage quota is full", field: "file" })

/**
 * Holds `size` more bytes of the storage quota until the transaction commits: takes the
 * workspace's quota lock, then re-reads usage, so parallel uploads that each fit alone cannot
 * together pass the quota.
 */
export const reserveStorage = (size: number) =>
  Effect.gen(function* () {
    const store = yield* FileStore
    yield* store.lockStorageQuota()
    const { usedBytes, quotaBytes } = yield* fileLimits
    if (usedBytes + size > quotaBytes) return yield* quotaFull()
  })

/** Removes blobs an upload stored before its command failed; best effort, as nothing points at them. */
export const deleteBlobs = (keys: ReadonlyArray<string | null>) =>
  Effect.gen(function* () {
    const blobs = yield* BlobStore
    yield* Effect.forEach(
      keys.filter((key) => key !== null),
      (key) => Effect.ignore(blobs.delete(key)),
      { discard: true },
    )
  })

/**
 * Uploaded content as a `Blob`, typically a file staged on disk, so it is read as a stream and
 * never held in memory whole. It has no JSON form: upload routes carry no idempotency key.
 */
export const FileContent = Schema.instanceOf(Blob)

export const UploadFileInput = Schema.Struct({
  parentId: EntityId,
  name: Schema.String,
  content: FileContent,
})

/**
 * Whether the actor may upload onto `parentId`: editors upload onto documents, tasks and the like;
 * commenters may attach to comments and messages. Needs no upload content, so routes check it
 * before they read the request body.
 */
export const authorizeUpload = (parentId: EntityId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const parent = yield* parentRow(parentId)
    const commentable = parent.type === "comment" || parent.type === "message"
    yield* authz.requireOn(commentable ? "file.comment" : "file.create", parentId)
    if (parent.projectId !== null) yield* assertWritable(parent.projectId)
  })

/** Stores an uploaded file (see `authorizeUpload`). The MIME type is sniffed from the content. */
export const uploadFile = Command.make("file.upload", {
  input: UploadFileInput,
  output: FileRef,
  authorize: (input) => authorizeUpload(input.parentId),
  // Hashing and storing happen before the transaction opens, so a large upload holds no
  // connection or lock while its bytes are read and written.
  prepare: (input) =>
    Effect.gen(function* () {
      const blobs = yield* BlobStore
      const limits = yield* fileLimits
      const size = input.content.size
      if (size === 0) {
        return yield* new ValidationError({ message: "The file is empty", field: "file" })
      }
      if (size > limits.uploadLimitBytes) {
        const mb = Math.round(limits.uploadLimitBytes / MEGABYTE)
        return yield* new ValidationError({
          message: `The file is larger than the ${mb} MB upload limit`,
          field: "file",
        })
      }
      // A fast refusal before any bytes are stored; `reserveStorage` decides under the lock.
      if (limits.usedBytes + size > limits.quotaBytes) return yield* quotaFull()

      const media = yield* MediaProcessor
      const mime = yield* media.sniffMime(input.content)
      const sha256 = yield* media.sha256Hex(input.content)
      const thumbnail = yield* media.thumbnail(input.content, mime)
      const id = yield* newId<FileId>()
      const storageKey = `originals/${id}`
      const thumbnailKey = thumbnail === null ? null : `thumbnails/${id}.webp`
      // Blobs go first: a failed command removes them (`discard`), never a row without bytes.
      yield* blobs.put(storageKey, input.content).pipe(Effect.orDie)
      if (thumbnail !== null && thumbnailKey !== null) {
        yield* blobs.put(thumbnailKey, thumbnail).pipe(Effect.orDie)
      }
      return { id, size, mime, sha256, storageKey, thumbnailKey }
    }),
  discard: (stored) => deleteBlobs([stored.storageKey, stored.thumbnailKey]),
  run: (input, stored) =>
    Effect.gen(function* () {
      const store = yield* FileStore
      const userId = yield* currentUser("file.upload")
      const parent = yield* parentRow(input.parentId)
      const { id, size, mime, sha256, storageKey, thumbnailKey } = stored
      const name = cleanFileName(input.name)
      yield* reserveStorage(size)

      yield* createEntity({
        id,
        type: "file",
        title: name,
        searchText: name,
        parentId: input.parentId,
        projectId: parent.projectId,
      })
      yield* store.insertFile({
        id,
        storageKey,
        thumbnailKey,
        name,
        mime,
        size,
        sha256,
        uploadedBy: userId,
        scanStatus: "skipped",
      })
      yield* record({
        action: "file.uploaded",
        entityId: id,
        entityType: "file",
        projectId: parent.projectId,
        details: { name, mime, size, parentId: input.parentId },
      })
      return {
        id,
        name,
        mime,
        size,
        url: `/files/${id}`,
        thumbnailUrl: thumbnailKey === null ? null : `/files/${id}/thumb`,
      }
    }),
})

export const PurgeFileInput = Schema.Struct({ fileId: FileId })
export const PurgedFile = Schema.Struct({
  storageKey: Schema.String,
  thumbnailKey: Schema.NullOr(Schema.String),
})

/**
 * Deletes an orphaned file's row and tombstones its entity; the caller removes the blobs after
 * commit. The orphan condition is checked again under the file's row lock: a file whose parent
 * came back since cleanup listed it is not found, and stays. System only: users cannot purge.
 */
export const purgeFile = Command.make("file.purge", {
  input: PurgeFileInput,
  output: PurgedFile,
  authorize: () => requireSystem("file.purge"),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* FileStore
      const row = yield* store.lockForPurge(input.fileId)
      if (row === undefined || !row.unreferenced || !row.orphaned) {
        return yield* new NotFound({ entity: "file", id: input.fileId })
      }
      yield* store.deleteFile(input.fileId)
      yield* softDeleteEntity(input.fileId)
      yield* record({
        action: "file.deleted",
        entityId: input.fileId,
        entityType: "file",
        projectId: row.projectId,
        details: { name: row.name, reason: "orphaned" },
      })
      return { storageKey: row.storageKey, thumbnailKey: row.thumbnailKey }
    }),
})

/** Stamps `unreferenced_at` on files whose own entity or any entity above it has been deleted. */
export const markOrphanedFiles = Command.make("files.mark_orphaned", {
  input: Schema.Struct({}),
  output: Schema.Struct({ marked: Schema.Int }),
  authorize: () => requireSystem("files.mark_orphaned"),
  run: () =>
    Effect.gen(function* () {
      const store = yield* FileStore
      const marked = yield* store.markOrphaned(new Date())
      if (marked > 0) {
        yield* record({ action: "files.unreferenced", details: { count: marked } })
      }
      return { marked }
    }),
})
