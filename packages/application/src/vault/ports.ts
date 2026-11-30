/**
 * Ports for Obsidian vaults: the zip codec (`VaultArchive`) and the import records
 * (`VaultImportStore`). The rules (limits, paths, what goes where) live in the use cases; the
 * codec only reads and writes the zip format, and fails rather than trusting a declared size.
 */
import type {
  VaultImportFailure,
  VaultImportId,
  VaultImportPhase,
  VaultImportReport,
  VaultImportStatus,
} from "@audit/domain/docs/vault"
import type { DocId, EntityId, UserId } from "@audit/domain/ids"
import { Context, type Effect, Schema, type Stream } from "effect"

/** One entry of a zip's central directory, as declared there. */
export interface ZipEntry {
  /** The entry's name as stored (UTF-8, or CP437 without the UTF-8 flag), unvalidated. */
  readonly name: string
  readonly directory: boolean
  /** A symbolic link (Unix mode in the external attributes): never followed or extracted. */
  readonly symlink: boolean
  readonly encrypted: boolean
  /** 0 stored, 8 deflate; anything else cannot be read. */
  readonly method: number
  /** Declared sizes; `read` fails when the data does not match `size`. */
  readonly size: number
  readonly compressedSize: number
  /** Offset of the local header in the zip. */
  readonly offset: number
  readonly crc32: number
}

export const VaultArchiveErrorReason = Schema.Literals([
  /** No end of central directory, or a directory that does not parse. */
  "not_a_zip",
  /** More entries than allowed. */
  "too_many_entries",
  /** Data that does not inflate, or inflates to other than its declared size or checksum. */
  "corrupt",
  /** A method other than stored or deflate, encryption, or ZIP64. */
  "unsupported",
])
export type VaultArchiveErrorReason = typeof VaultArchiveErrorReason.Type

export class VaultArchiveError extends Schema.TaggedError<VaultArchiveError>()(
  "VaultArchiveError",
  { reason: VaultArchiveErrorReason, entry: Schema.String },
) {}

/** One file to write into a zip. */
export interface ZipFile {
  /** Path inside the zip, `/`-separated, already safe. */
  readonly path: string
  readonly content: Uint8Array | Blob
  /** Deflate it (text); stored as is otherwise (media is compressed already). */
  readonly compress: boolean
}

export interface VaultArchiveShape {
  /**
   * The entries of the zip's central directory, in their stored order, reading only the end of
   * the zip. Fails with `too_many_entries` as soon as the directory declares more than
   * `maxEntries`, before reading them.
   */
  readonly list: (
    zip: Blob,
    options: { readonly maxEntries: number },
  ) => Effect.Effect<ReadonlyArray<ZipEntry>, VaultArchiveError>
  /**
   * An entry's bytes. Inflation stops as soon as the output passes the declared `size`, so a zip
   * bomb costs at most `size` bytes of memory; output shorter than `size` or with another CRC-32
   * fails with `corrupt`.
   */
  readonly read: (zip: Blob, entry: ZipEntry) => Effect.Effect<Uint8Array, VaultArchiveError>
  /**
   * A zip of `files`, written as they arrive: each entry's bytes are read once, so memory holds
   * one entry at a time. No ZIP64: callers keep the total under 4 GiB.
   */
  readonly write: <E, R>(files: Stream.Stream<ZipFile, E, R>) => Stream.Stream<Uint8Array, E, R>
}

export class VaultArchive extends Context.Service<VaultArchive, VaultArchiveShape>()(
  "@audit/application/VaultArchive",
) {}

/** A vault import as stored. */
export interface VaultImportRow {
  readonly id: VaultImportId
  readonly createdBy: UserId
  readonly parentId: EntityId
  readonly name: string
  /** Blob key of the uploaded zip until the import ends. */
  readonly zipKey: string | null
  readonly status: VaultImportStatus
  readonly phase: VaultImportPhase
  readonly done: number
  readonly total: number
  readonly rootDocId: DocId | null
  readonly report: VaultImportReport | null
  readonly failure: VaultImportFailure | null
  readonly createdAt: Date
  readonly finishedAt: Date | null
}

export interface NewVaultImport {
  readonly id: VaultImportId
  readonly createdBy: UserId
  readonly parentId: EntityId
  readonly name: string
  readonly zipKey: string
}

/** Columns a running import updates. */
export interface VaultImportPatch {
  readonly status?: VaultImportStatus
  readonly phase?: VaultImportPhase
  readonly done?: number
  readonly total?: number
  readonly rootDocId?: DocId | null
  readonly report?: VaultImportReport | null
  readonly failure?: VaultImportFailure | null
  readonly zipKey?: string | null
  readonly finishedAt?: Date | null
}

export interface VaultImportStoreShape {
  readonly insert: (row: NewVaultImport) => Effect.Effect<void>
  readonly find: (id: VaultImportId) => Effect.Effect<VaultImportRow | undefined>
  readonly update: (id: VaultImportId, patch: VaultImportPatch) => Effect.Effect<void>
}

export class VaultImportStore extends Context.Service<VaultImportStore, VaultImportStoreShape>()(
  "@audit/application/VaultImportStore",
) {}
