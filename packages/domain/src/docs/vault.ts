/**
 * Obsidian vaults: importing a vault `.zip` into the doc tree (a background job with progress and a
 * report) and exporting a folder, project or the workspace as one.
 */
import { Schema } from "effect"
import { DocId, EntityId, Uuid } from "../ids.ts"
import { ImportIssue, MarkdownMode } from "./schema.ts"

export const VaultImportId = Uuid.pipe(Schema.brand("VaultImportId"))
export type VaultImportId = typeof VaultImportId.Type

/** Most notes (`.md` files) one vault import takes. */
export const VAULT_MAX_NOTES = 5000
/** Most entries (files and folders) a vault `.zip` may hold. */
export const VAULT_MAX_ENTRIES = 20_000
/** Largest vault `.zip` accepted, in bytes. */
export const VAULT_MAX_ZIP_BYTES = 1024 * 1024 * 1024
/** Most bytes a vault's entries may hold once uncompressed, all together. */
export const VAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024
/** Largest note, in bytes: a stored doc holds at most 1 MiB of text. */
export const VAULT_MAX_NOTE_BYTES = 1024 * 1024
/** Deepest folder nesting inside a vault. */
export const VAULT_MAX_DEPTH = 32
/** Longest path inside a vault, in UTF-8 bytes, and longest single name. */
export const VAULT_MAX_PATH_BYTES = 1024
export const VAULT_MAX_NAME_BYTES = 255
/** Most issues an import report lists; the rest are counted. */
export const VAULT_MAX_REPORTED_ISSUES = 1000
/** Most bytes a vault export may hold, notes and attachments together. */
export const VAULT_MAX_EXPORT_BYTES = 2 * 1024 * 1024 * 1024

export const VaultImportStatus = Schema.Literals(["queued", "running", "done", "failed"])
export type VaultImportStatus = typeof VaultImportStatus.Type

/** What a running import is doing: reading the zip, storing attachments, writing the docs. */
export const VaultImportPhase = Schema.Literals([
  "queued",
  "reading",
  "attachments",
  "notes",
  "done",
])
export type VaultImportPhase = typeof VaultImportPhase.Type

/**
 * Why an import stopped without importing anything: not a readable zip, over a limit (notes,
 * entries, size, nesting), an entry whose path leaves the vault, the storage quota, the importer
 * lost access to the target folder, or an unexpected error.
 */
export const VaultImportFailure = Schema.Literals([
  "not_a_zip",
  "too_many_notes",
  "too_many_entries",
  "too_large",
  "too_deep",
  "unsafe_path",
  "quota",
  "forbidden",
  "failed",
])
export type VaultImportFailure = typeof VaultImportFailure.Type

/** What an import brought in, and every issue it noted (the first `VAULT_MAX_REPORTED_ISSUES`). */
export const VaultImportReport = Schema.Struct({
  notes: Schema.Int,
  folders: Schema.Int,
  attachments: Schema.Int,
  /** Wikilinks, embeds and Markdown links that point at a doc, heading, block or file. */
  resolvedLinks: Schema.Int,
  /** Links left unresolved; each is listed as an `unresolved_link` or `ambiguous_link` issue. */
  unresolvedLinks: Schema.Int,
  issues: Schema.Array(ImportIssue),
  /** Issues beyond the listed ones. */
  moreIssues: Schema.Int,
})
export type VaultImportReport = typeof VaultImportReport.Type

/** A vault import as its importer sees it while it runs and after. */
export const VaultImport = Schema.Struct({
  id: VaultImportId,
  /** The folder (a project, the space or a doc) the vault is imported under. */
  parentId: EntityId,
  /** The uploaded zip's file name, without `.zip`. */
  name: Schema.String,
  status: VaultImportStatus,
  phase: VaultImportPhase,
  /** Steps done of `total` in the current phase. */
  done: Schema.Int,
  total: Schema.Int,
  /** The doc the vault was imported as, once done. */
  rootDocId: Schema.NullOr(DocId),
  report: Schema.NullOr(VaultImportReport),
  failure: Schema.NullOr(VaultImportFailure),
  createdAt: Schema.Date,
  finishedAt: Schema.NullOr(Schema.Date),
})
export type VaultImport = typeof VaultImport.Type

/** `POST /api/vault/export`: a folder (doc), project or, without `rootId`, the workspace. */
export const VaultExportQuery = Schema.Struct({
  rootId: Schema.optional(EntityId),
  mode: Schema.optional(MarkdownMode),
})
export type VaultExportQuery = typeof VaultExportQuery.Type
