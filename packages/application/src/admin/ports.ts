/**
 * Admin persistence: workspace settings and branding, sign-up requests, retention purges, secret
 * rotation, and the admin console's read models (overview, access review, export, job status).
 */
import type { Actor } from "@audit/domain/actor"
import type { EntityId, FileId, UserId } from "@audit/domain/ids"
import type { SignupPolicy, WorkspaceSettings } from "@audit/domain/identity/schema"
import type { ResourceRole, WorkspaceRole } from "@audit/domain/roles"
import { Context, type Effect } from "effect"
import type { Sealed } from "../shared/secrets.ts"

/** The workspace row; `settings` is the stored JSON, including the internal `vapid` key. */
export interface AdminWorkspace {
  readonly name: string
  readonly settings: Record<string, unknown>
  readonly signupPolicy: SignupPolicy
}

/** Columns a settings write may change next to the settings JSON. */
export interface WorkspaceColumns {
  readonly name?: string
  readonly logoFileId?: string
  readonly signupPolicy?: { readonly mode: "closed" | "domains"; readonly domains: string[] }
}

export interface LogoFile {
  readonly id: FileId
  readonly storageKey: string
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly sha256: string
  readonly uploadedBy: UserId
}

export interface SelfInvite {
  readonly tokenHash: string
  readonly email: string
  readonly expiresAt: Date
}

export interface SignupRequestRow {
  readonly id: string
  readonly name: string | null
  readonly email: string
  readonly requestedAt: Date
}

/** One output row of the soft-delete purge: an entity removed (`label` is its type) or a blob. */
export interface PurgedRow {
  readonly kind: "entity" | "blob"
  readonly label: string | null
  readonly storageKey: string | null
  readonly thumbnailKey: string | null
}

export interface SealedAiKey {
  readonly id: string
  readonly ciphertext: string | null
  readonly nonce: string | null
}

/** A user's TOTP secret and backup codes, both encrypted by the authentication provider. */
export interface EncryptedTwoFactor {
  readonly id: string
  readonly secret: string
  readonly backupCodes: string
}

export interface AdminStoreShape {
  /**
   * Merges `settings` into the stored settings JSON key by key in one statement (so concurrent
   * writes of other keys survive and the internal `vapid` key is never touched), writes `columns`
   * and bumps `updated_at`.
   */
  readonly updateWorkspace: (
    settings: Partial<WorkspaceSettings>,
    columns: WorkspaceColumns,
  ) => Effect.Effect<void>
  /** Inserts the file row of an uploaded logo (no thumbnail, scan skipped). */
  readonly insertLogoFile: (file: LogoFile) => Effect.Effect<void>
  /** Points the workspace logo at `fileId` and bumps `updated_at`. */
  readonly updateWorkspaceLogo: (fileId: FileId) => Effect.Effect<void>
  /**
   * The current workspace logo, locking the workspace row (`FOR UPDATE`); must run inside
   * `Transactions.withTransaction`.
   */
  readonly lockWorkspaceLogo: () => Effect.Effect<FileId | null>
  /** Whether `fileId` is a live file `uploadLogo` created: a file entity with no parent or project. */
  readonly isLogoFile: (fileId: FileId) => Effect.Effect<boolean>
  /** Whether an account with this (normalized) email exists. */
  readonly existsUserWithEmail: (email: string) => Effect.Effect<boolean>
  /** Revokes unused, unrevoked self sign-up invites (no creator) for `email`. */
  readonly revokeSelfInvites: (email: string) => Effect.Effect<void>
  /** Inserts a single-use member invite with no creator and no note. */
  readonly insertSelfInvite: (invite: SelfInvite) => Effect.Effect<void>
  /** Inserts a sign-up request, or refreshes the existing one for the same email. */
  readonly upsertSignupRequest: (request: {
    readonly email: string
    readonly name: string | null
    readonly expiresAt: Date
  }) => Effect.Effect<void>
  /** Deletes an unexpired request and returns its email, or `undefined` when none matched. */
  readonly deleteLiveSignupRequest: (
    id: string,
  ) => Effect.Effect<{ readonly email: string } | undefined>
  /** Deletes a request whatever its expiry; `false` when none matched. */
  readonly deleteSignupRequest: (id: string) => Effect.Effect<boolean>
  /** Runs `trail_purge(days)` (which switches to the retention role) and returns the rows removed. */
  readonly purgeTrail: (retentionDays: number) => Effect.Effect<number>
  /**
   * Deletes every entity tree soft-deleted before `cutoff` whose rows are all past it; returns the
   * removed entities and the blobs of purged files.
   */
  readonly purgeSoftDeleted: (cutoff: Date) => Effect.Effect<ReadonlyArray<PurgedRow>>
  /** AI provider keys that have both a ciphertext and a nonce. */
  readonly listSealedAiKeys: () => Effect.Effect<ReadonlyArray<SealedAiKey>>
  readonly updateAiKey: (id: string, sealed: Sealed) => Effect.Effect<void>
  /** The sealed trail HMAC key; `undefined` when the row does not exist. */
  readonly findTrailKey: () => Effect.Effect<
    { readonly ciphertext: string | null; readonly nonce: string | null } | undefined
  >
  readonly updateTrailKey: (sealed: Sealed) => Effect.Effect<void>
  /**
   * Every enrolled second factor. Must run inside `Transactions.withTransaction`; takes
   * `FOR UPDATE`.
   */
  readonly lockTwoFactorSecrets: () => Effect.Effect<ReadonlyArray<EncryptedTwoFactor>>
  readonly updateTwoFactorSecrets: (
    id: string,
    encrypted: { readonly secret: string; readonly backupCodes: string },
  ) => Effect.Effect<void>
  /** Replaces only the `vapid` key of the settings JSON. */
  readonly updateVapid: (value: {
    readonly publicKey: string
    readonly sealed: Sealed
  }) => Effect.Effect<void>
}

export class AdminStore extends Context.Service<AdminStore, AdminStoreShape>()(
  "@audit/application/AdminStore",
) {}

/** One grant row, joined with the entity it grants access to. */
export interface GrantRow {
  readonly entityId: string
  readonly entityTitle: string
  readonly entityType: string
  readonly principalType: "user" | "team" | "role"
  readonly principalId: string | null
  readonly principalRole: WorkspaceRole | null
  readonly role: string
}

export interface LiveEntity {
  readonly id: string
  readonly title: string
  readonly type: string
  readonly parentId: string | null
  readonly restricted: boolean
}

/** The principals one person acts as, for the access review. */
export interface GrantReach {
  readonly userId: UserId
  readonly teamIds: ReadonlyArray<string>
  readonly workspaceRole: WorkspaceRole | null
}

export interface ExportMember {
  readonly userId: string
  readonly name: string
  readonly email: string
  readonly role: WorkspaceRole
}

export interface ExportEntity {
  readonly id: string
  readonly type: string
  readonly title: string
  readonly projectId: string | null
  readonly parentId: string | null
  readonly createdBy: string | null
}

/** A trail event's position, time and `details.count`. */
export interface TrailCountMark {
  readonly seq: number
  readonly at: Date
  readonly count: number | null
}

export interface AdminReadsShape {
  readonly findWorkspace: () => Effect.Effect<AdminWorkspace | undefined>
  /** Files waiting for cleanup (`unreferenced_at` set) and files whose entity is soft-deleted. */
  readonly countFileStates: () => Effect.Effect<{
    readonly orphaned: number
    readonly softDeleted: number
  }>
  readonly listMemberIds: () => Effect.Effect<ReadonlyArray<UserId>>
  /** Workspace roles of these people who are active members; others are absent. */
  readonly listActiveMemberRoles: (
    userIds: ReadonlyArray<UserId>,
  ) => Effect.Effect<ReadonlyArray<{ readonly userId: UserId; readonly role: WorkspaceRole }>>
  /** Team memberships of these people. */
  readonly listTeamMemberships: (
    userIds: ReadonlyArray<UserId>,
  ) => Effect.Effect<ReadonlyArray<{ readonly userId: UserId; readonly teamId: string }>>
  /** Each person's effective role on the entity; people without one are absent. */
  readonly listRolesOn: (
    userIds: ReadonlyArray<UserId>,
    entityId: EntityId,
  ) => Effect.Effect<ReadonlyArray<{ readonly userId: UserId; readonly role: ResourceRole }>>
  /** Invites neither revoked, expired at `now`, nor used up. */
  readonly countPendingInvites: (now: Date) => Effect.Effect<number>
  readonly countTrailEvents: () => Effect.Effect<number>
  /** A not-deleted entity. */
  readonly findLiveEntity: (id: string) => Effect.Effect<LiveEntity | undefined>
  /** Grants on any of `resourceIds`. */
  readonly listGrantsOn: (
    resourceIds: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<GrantRow>>
  readonly listTeamsOf: (
    userId: UserId,
  ) => Effect.Effect<ReadonlyArray<{ readonly teamId: string; readonly name: string }>>
  /**
   * Grants on not-deleted entities `viewer` can see that reach `reach` directly, through a team or
   * through its role.
   */
  readonly listGrantsReaching: (
    viewer: Actor,
    reach: GrantReach,
  ) => Effect.Effect<ReadonlyArray<GrantRow & { readonly restricted: boolean }>>
  /** Not-deleted children of any of `parentIds` (non-empty). */
  readonly listLiveChildren: (
    parentIds: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly parentId: string | null; readonly restricted: boolean }>
  >
  readonly listExportMembers: () => Effect.Effect<ReadonlyArray<ExportMember>>
  /** Not-deleted entities `viewer` can see with id after `after`, in id order. */
  readonly listExportEntities: (
    viewer: Actor,
    after: string | null,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<ExportEntity>>
  /** Unexpired sign-up requests, oldest first. */
  readonly listPendingSignups: () => Effect.Effect<ReadonlyArray<SignupRequestRow>>
  /** The latest trail event with `action`. */
  readonly findLatestTrailCount: (action: string) => Effect.Effect<TrailCountMark | undefined>
}

export class AdminReads extends Context.Service<AdminReads, AdminReadsShape>()(
  "@audit/application/AdminReads",
) {}
