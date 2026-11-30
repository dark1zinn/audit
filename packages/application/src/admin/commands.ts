/**
 * Admin writes: security and sign-up policy, branding, retention windows, the email test, and the
 * workspace export. All need `workspace.settings` (owner or admin) except where noted.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { ValidationError } from "@audit/domain/errors"
import { defaultWorkspaceSettings, type WorkspaceSettings } from "@audit/domain/identity/schema"
import {
  BrandingInput,
  EditorSettingsInput,
  EmailTestInput,
  OrphanCleanupResult,
  RetentionInput,
  SecurityInput,
} from "@audit/domain/admin/schema"
import type { FileId } from "@audit/domain/ids"
import { FileRef } from "@audit/domain/files/schema"
import { BlobStore } from "../shared/blob-store.ts"
import { Effect, Option, Schema, Stream } from "effect"
import * as Command from "../command.ts"
import { Authz } from "../authz.ts"
import { Mailer } from "../notifications/mail.ts"
import { cleanupOrphanedFiles } from "../files/cleanup.ts"
import { currentUser } from "../current-user.ts"
import { createEntity, softDeleteEntity } from "../entities.ts"
import { deleteBlobs, FileContent, reserveStorage } from "../files/commands.ts"
import { cleanFileName } from "../files/media.ts"
import { MediaProcessor } from "../files/ports.ts"
import { fileLimits } from "../files/queries.ts"
import { emit, record } from "../trail.ts"
import { newId } from "../shared/ids.ts"
import { AdminReads, AdminStore, type WorkspaceColumns } from "./ports.ts"

/** Merges the changed settings keys into the stored JSON; other keys, `vapid` included, stay put. */
const saveSettings = (settings: Partial<WorkspaceSettings>, columns: WorkspaceColumns) =>
  Effect.gen(function* () {
    const store = yield* AdminStore
    yield* store.updateWorkspace(settings, columns)
  })

export const requireSettings = () =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("workspace.settings")
  })

export const updateSecurity = Command.make("admin.updateSecurity", {
  input: SecurityInput,
  output: SecurityInput,
  authorize: () => requireSettings(),
  run: (input) =>
    Effect.gen(function* () {
      yield* saveSettings(
        { breachedPasswordCheck: input.breachedPasswordCheck },
        {
          signupPolicy: { mode: input.signupPolicy.mode, domains: [...input.signupPolicy.domains] },
        },
      )
      yield* record({
        action: "admin.security_updated",
        details: {
          signupMode: input.signupPolicy.mode,
          signupDomains: input.signupPolicy.domains,
          breachedPasswordCheck: input.breachedPasswordCheck,
        },
      })
      return input
    }),
})

/** Soft-deletes the logo `next` replaces, so the purge removes its row and blob. */
const retireLogo = (previous: FileId | null, next: FileId) =>
  previous === null || previous === next ? Effect.void : softDeleteEntity(previous)

/**
 * The logo may only point at a file `uploadLogo` created; any other id (an attachment, a missing
 * file) gets the same refusal, so the answer tells nothing about it.
 */
export const updateBranding = Command.make("admin.updateBranding", {
  input: BrandingInput,
  output: BrandingInput,
  authorize: () => requireSettings(),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* AdminStore
      if (input.logoFileId !== undefined) {
        const previous = yield* store.lockWorkspaceLogo()
        if (input.logoFileId !== previous && !(yield* store.isLogoFile(input.logoFileId))) {
          return yield* new ValidationError({
            message: "Upload the logo through the branding page",
            field: "logoFileId",
          })
        }
        yield* retireLogo(previous, input.logoFileId)
      }
      yield* saveSettings(
        { accentColor: input.accentColor, defaultTheme: input.defaultTheme },
        {
          name: input.name,
          ...(input.logoFileId === undefined ? {} : { logoFileId: input.logoFileId }),
        },
      )
      yield* record({
        action: "workspace.branding_updated",
        details: {
          name: input.name,
          logoFileId: input.logoFileId ?? null,
          accentColor: input.accentColor,
          defaultTheme: input.defaultTheme,
        },
      })
      yield* emit({
        _tag: "WorkspaceUpdated",
        entityId: null,
        projectId: null,
        actorId: actorUserId(yield* CurrentActor),
        version: null,
      })
      return input
    }),
})

export const updateRetention = Command.make("admin.updateRetention", {
  input: RetentionInput,
  output: RetentionInput,
  authorize: () => requireSettings(),
  run: (input) =>
    Effect.gen(function* () {
      yield* saveSettings(
        {
          trailRetentionDays: input.trailRetentionDays,
          softDeleteRetentionDays: input.softDeleteRetentionDays,
        },
        {},
      )
      yield* record({
        action: "admin.retention_updated",
        details: {
          trailRetentionDays: input.trailRetentionDays,
          softDeleteRetentionDays: input.softDeleteRetentionDays,
        },
      })
      return input
    }),
})

/**
 * The workspace's editor switches. `WorkspaceUpdated` makes open clients refetch `Me`, so turning
 * source mode off returns every open source-mode tab to live preview.
 */
export const updateEditor = Command.make("admin.updateEditor", {
  input: EditorSettingsInput,
  output: EditorSettingsInput,
  authorize: () => requireSettings(),
  run: (input) =>
    Effect.gen(function* () {
      yield* saveSettings({ editor: { sourceMode: input.sourceMode } }, {})
      yield* record({
        action: "workspace.editor_updated",
        details: { sourceMode: input.sourceMode },
      })
      yield* emit({
        _tag: "WorkspaceUpdated",
        entityId: null,
        projectId: null,
        actorId: actorUserId(yield* CurrentActor),
        version: null,
      })
      return input
    }),
})

export const sendEmailTest = Command.make("admin.emailTest", {
  input: EmailTestInput,
  output: EmailTestInput,
  authorize: () => requireSettings(),
  // The mail goes out before the transaction: SMTP holds no connection and a retried
  // transaction does not send it twice.
  prepare: (input) =>
    Effect.gen(function* () {
      const mailer = yield* Mailer
      if (!mailer.enabled) {
        return yield* new ValidationError({ message: "Email is not configured on this server" })
      }
      yield* mailer
        .send({
          to: input.to,
          subject: "Audit: test email",
          text: "This is a test message from your workspace admin console. Email delivery works.",
        })
        .pipe(
          Effect.catch(() =>
            Effect.fail(new ValidationError({ message: "The test email could not be sent" })),
          ),
        )
    }),
  run: (input) =>
    Effect.gen(function* () {
      yield* record({ action: "email.test_sent", details: {} })
      return input
    }),
})

/** Keys of the settings JSON an export may carry; the `vapid` private key never leaves the server. */
const exportedSettingKeys = Object.keys(defaultWorkspaceSettings)

/** Records the export. The rows come from `workspaceExport`, which the route streams after this. */
export const exportWorkspace = Command.make("admin.exportWorkspace", {
  input: Schema.Struct({}),
  output: Schema.Void,
  authorize: () => requireSettings(),
  run: () => record({ action: "workspace.exported" }),
})

const EXPORT_PAGE_SIZE = 500
const jsonLine = (value: object) => `${JSON.stringify(value)}\n`

/**
 * The workspace as JSON Lines: one settings line, one line per member, then every visible entity
 * in id order, read a page at a time. Checks `workspace.settings` itself.
 */
export const workspaceExport = Effect.gen(function* () {
  yield* requireSettings()
  const actor = yield* CurrentActor
  const reads = yield* AdminReads

  const ws = yield* reads.findWorkspace()
  const stored = ws?.settings ?? {}
  const settings = Object.fromEntries(exportedSettingKeys.map((key) => [key, stored[key]]))

  const members = yield* reads.listExportMembers()

  const header = Stream.make(jsonLine({ record: "workspace", name: ws?.name, settings }))
  const memberLines = Stream.fromIterable(members).pipe(
    Stream.map((member) => jsonLine({ record: "member", ...member })),
  )
  const entityLines = Stream.paginate(null as string | null, (after) =>
    reads.listExportEntities(actor, after, EXPORT_PAGE_SIZE).pipe(
      Effect.map((rows) => {
        const last = rows.at(-1)
        const next =
          rows.length < EXPORT_PAGE_SIZE || last === undefined
            ? Option.none()
            : Option.some(last.id)
        return [rows.map((row) => jsonLine({ record: "entity", ...row })), next] as const
      }),
    ),
  )
  const encoder = new TextEncoder()
  return header.pipe(
    Stream.concat(memberLines),
    Stream.concat(entityLines),
    Stream.map((text) => encoder.encode(text)),
  )
})

export const runOrphanCleanup = Command.make("admin.runOrphanCleanup", {
  input: Schema.Struct({}),
  output: OrphanCleanupResult,
  authorize: () => requireSettings(),
  run: () =>
    Effect.gen(function* () {
      // A system job: the admin's rights over each file's owner must not decide what gets purged.
      const result = yield* cleanupOrphanedFiles.pipe(
        Effect.provideService(CurrentActor, { _tag: "system", reason: "orphan-cleanup" } as const),
        Effect.orDie,
      )
      yield* record({ action: "admin.orphan_cleanup_ran", details: { purged: result.purged } })
      return result
    }),
})

/** Largest logo accepted; the route allows multipart framing on top. */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024
const LOGO_MIMES: ReadonlyArray<string> = ["image/png", "image/jpeg", "image/webp"]

/**
 * Stores the workspace logo as a file with no parent, then points `workspace.logoFileId` at it.
 * Only PNG, JPEG and WebP are accepted; the MIME type is sniffed from the bytes.
 */
export const uploadLogo = Command.make("admin.uploadLogo", {
  input: Schema.Struct({ name: Schema.String, content: FileContent }),
  output: FileRef,
  authorize: () => requireSettings(),
  // Checked, hashed and stored before the transaction opens, as uploadFile does.
  prepare: (input) =>
    Effect.gen(function* () {
      const blobs = yield* BlobStore
      const size = input.content.size
      if (size === 0) {
        return yield* new ValidationError({ message: "The logo is empty", field: "file" })
      }
      if (size > LOGO_MAX_BYTES) {
        return yield* new ValidationError({
          message: "The logo is larger than 2 MB",
          field: "file",
        })
      }
      // A fast refusal before the logo is stored; `reserveStorage` decides under the lock.
      const limits = yield* fileLimits
      if (limits.usedBytes + size > limits.quotaBytes) {
        return yield* new ValidationError({
          message: "The workspace storage quota is full",
          field: "file",
        })
      }
      const media = yield* MediaProcessor
      const mime = yield* media.sniffMime(input.content)
      if (!LOGO_MIMES.includes(mime)) {
        return yield* new ValidationError({
          message: "The logo must be a PNG, JPEG or WebP image",
          field: "file",
        })
      }
      const sha256 = yield* media.sha256Hex(input.content)
      const id = yield* newId<FileId>()
      const storageKey = `originals/${id}`
      // Blob first: a failed command removes it (`discard`), never a row without bytes.
      yield* blobs.put(storageKey, input.content).pipe(Effect.orDie)
      return { id, size, mime, sha256, storageKey }
    }),
  discard: (stored) => deleteBlobs([stored.storageKey]),
  run: (input, stored) =>
    Effect.gen(function* () {
      const store = yield* AdminStore
      const userId = yield* currentUser("admin.uploadLogo")
      const { id, size, mime, sha256, storageKey } = stored
      const name = cleanFileName(input.name)
      yield* reserveStorage(size)
      yield* createEntity({
        id,
        type: "file",
        title: name,
        searchText: name,
        parentId: null,
        projectId: null,
      })
      yield* store.insertLogoFile({ id, storageKey, name, mime, size, sha256, uploadedBy: userId })
      const previous = yield* store.lockWorkspaceLogo()
      yield* store.updateWorkspaceLogo(id)
      yield* retireLogo(previous, id)
      yield* record({
        action: "workspace.branding_updated",
        entityId: id,
        entityType: "file",
        projectId: null,
        details: { logoFileId: id, name, mime, size },
      })
      return { id, name, mime, size, url: `/files/${id}`, thumbnailUrl: null }
    }),
})
