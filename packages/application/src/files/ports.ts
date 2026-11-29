/**
 * Ports for uploaded files. Bytes: the MIME type comes from the content, never the client; the
 * digest and thumbnail are derived from the same bytes. Rows: the `files` table and its entity.
 */
import type { EntityType } from "@audit/domain/entity"
import type { EntityId, FileId, ProjectId, UserId } from "@audit/domain/ids"
import { Context, type Effect } from "effect"

export interface MediaProcessorShape {
  /** Hex SHA-256 of the content, read as a stream. */
  readonly sha256Hex: (content: Blob) => Effect.Effect<string>
  /**
   * A WebP thumbnail of an image, or `null` when there is none: unsupported formats, undecodable
   * data and oversized images all go without one.
   */
  readonly thumbnail: (content: Blob, mime: string) => Effect.Effect<Uint8Array | null>
  /** The type a file is served as: sniffed from its first bytes, else plain text or opaque binary. */
  readonly sniffMime: (content: Blob) => Effect.Effect<string>
}

export class MediaProcessor extends Context.Service<MediaProcessor, MediaProcessorShape>()(
  "@audit/application/MediaProcessor",
) {}

/** The entity row a file hangs off (its access parent). */
export interface FileParent {
  readonly type: EntityType
  readonly projectId: ProjectId | null
  readonly deletedAt: Date | null
}

export interface NewFile {
  readonly id: FileId
  readonly storageKey: string
  readonly thumbnailKey: string | null
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly sha256: string
  readonly uploadedBy: UserId
  readonly scanStatus: "skipped"
}

/** A file row with the project of its entity, as purge needs it. */
export interface PurgeableFile {
  readonly name: string
  readonly storageKey: string
  readonly thumbnailKey: string | null
  readonly projectId: ProjectId | null
  /** Marked by the orphan job (`unreferenced_at` set). */
  readonly unreferenced: boolean
  /** The file's entity, or an entity above it, is soft-deleted. */
  readonly orphaned: boolean
}

export interface FileStoreShape {
  /** The entity a file would hang off, deleted or not; `undefined` when there is no such entity. */
  readonly findParent: (id: EntityId) => Effect.Effect<FileParent | undefined>
  readonly insertFile: (file: NewFile) => Effect.Effect<void>
  /**
   * Locks the file row (`FOR UPDATE`), then reads it joined to its entity (deleted entities
   * included), with whether it is still marked unreferenced and still orphaned as of after the
   * lock. Must run inside `Transactions.withTransaction`.
   */
  readonly lockForPurge: (id: FileId) => Effect.Effect<PurgeableFile | undefined>
  readonly deleteFile: (id: FileId) => Effect.Effect<void>
  /**
   * Stamps `unreferenced_at = at` on unmarked files whose own entity, or any entity above it along
   * `parent_id`, is deleted. Returns how many were marked.
   */
  readonly markOrphaned: (at: Date) => Effect.Effect<number>
  /**
   * Files marked unreferenced strictly before `cutoff` that are still orphaned: a file whose
   * entity and ancestors were restored since it was marked is left out.
   */
  readonly listUnreferencedBefore: (cutoff: Date) => Effect.Effect<ReadonlyArray<FileId>>
  /**
   * Serialises storage-quota checks across the workspace until the transaction ends, so two
   * uploads cannot both fit under the quota against the same usage. Must run inside
   * `Transactions.withTransaction`.
   */
  readonly lockStorageQuota: () => Effect.Effect<void>
}

export class FileStore extends Context.Service<FileStore, FileStoreShape>()(
  "@audit/application/FileStore",
) {}

/** Blob keys of a downloadable file. */
export interface FileDownload {
  readonly name: string
  readonly mime: string
  readonly storageKey: string
  readonly thumbnailKey: string | null
}

export interface FileReadsShape {
  /** The workspace settings document (`undefined` without a workspace row). */
  readonly findWorkspaceSettings: () => Effect.Effect<unknown>
  /** Total bytes of every stored file. */
  readonly sumStoredBytes: () => Effect.Effect<number>
  /** A file whose entity is live and which is not marked unreferenced. */
  readonly findDownload: (id: FileId) => Effect.Effect<FileDownload | undefined>
  /**
   * True when the file is the workspace's current logo and has no parent or project, as
   * `uploadLogo` creates it: a logo id pointing at an attached file grants nothing.
   */
  readonly isWorkspaceLogo: (id: FileId) => Effect.Effect<boolean>
}

export class FileReads extends Context.Service<FileReads, FileReadsShape>()(
  "@audit/application/FileReads",
) {}
