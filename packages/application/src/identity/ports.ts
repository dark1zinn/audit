import type { Actor } from "@audit/domain/actor"
import type { FileId, InviteId, ProjectId, TeamId, UserId } from "@audit/domain/ids"
import type {
  EditorPrefsInput,
  Locale,
  ProjectGrant,
  SignupPolicy,
  Team,
  TeamMember,
  UpdateProfileInput,
  Workspace,
  WorkspaceSettings,
} from "@audit/domain/identity/schema"
import type { TeamRole, WorkspaceRole } from "@audit/domain/roles"
import { Context, type Effect, type Redacted } from "effect"
import type { UniqueViolation } from "../shared/persistence.ts"

/** The credential session behind a request, as the authentication provider stores it. */
export interface AuthSession {
  readonly sessionId: string
  readonly userId: UserId
  /** The last recorded use of the session (`IdentityStore.touchSession`). */
  readonly updatedAt: Date
}

export interface AuthSessionLookupShape {
  /**
   * Reads the session the request's cookies carry, or `null` when there is none. The read never
   * extends the session: `Sessions` records activity itself once the session passed its checks.
   */
  readonly lookup: (headers: Headers) => Effect.Effect<AuthSession | null>
}

export class AuthSessionLookup extends Context.Service<AuthSessionLookup, AuthSessionLookupShape>()(
  "@audit/application/AuthSessionLookup",
) {}

export interface PasswordHasherShape {
  /** A hash of the password in the format the authentication provider verifies. */
  readonly hash: (password: string) => Effect.Effect<string>
}

export class PasswordHasher extends Context.Service<PasswordHasher, PasswordHasherShape>()(
  "@audit/application/PasswordHasher",
) {}

export interface AuthCipherShape {
  /**
   * Encrypts the way the authentication provider stores its own secrets at rest (TOTP secrets and
   * backup codes), under a key derived from the server secret.
   */
  readonly encrypt: (plaintext: string) => Effect.Effect<string>
  /** Dies when the value was not encrypted under this server secret. */
  readonly decrypt: (ciphertext: string) => Effect.Effect<string>
  /** The same cipher under another server secret, e.g. the previous one during a rotation. */
  readonly withKey: (secret: Redacted.Redacted<string>) => AuthCipherShape
}

export class AuthCipher extends Context.Service<AuthCipher, AuthCipherShape>()(
  "@audit/application/AuthCipher",
) {}

/**
 * Hands a generated first-run setup link to the operator outside the logs, which often leave the
 * machine: whoever holds the link can claim the workspace.
 */
export interface SetupLinkDropShape {
  /** Stores the link where only the operator can read it; returns where, to name in the log. */
  readonly store: (url: string) => Effect.Effect<string>
  /** Removes a stored link, once setup is done or no longer needed. */
  readonly remove: Effect.Effect<void>
}

export class SetupLinkDrop extends Context.Service<SetupLinkDrop, SetupLinkDropShape>()(
  "@audit/application/SetupLinkDrop",
) {}

// --- Records -----------------------------------------------------------------

/** A stored invite. Only the token's SHA-256 is kept. */
export interface InviteRecord {
  readonly id: InviteId
  readonly tokenHash: string
  readonly email: string | null
  readonly role: "member" | "guest"
  readonly teamIds: ReadonlyArray<TeamId>
  readonly projectGrants: ReadonlyArray<ProjectGrant>
  readonly expiresAt: Date
  readonly maxUses: number
  readonly useCount: number
  readonly revokedAt: Date | null
  readonly createdBy: UserId | null
  readonly note: string | null
  readonly createdAt: Date
}

export interface NewInvite {
  readonly tokenHash: string
  readonly email: string | null
  readonly role: "member" | "guest"
  readonly teamIds: ReadonlyArray<TeamId>
  readonly projectGrants: ReadonlyArray<ProjectGrant>
  readonly expiresAt: Date
  readonly maxUses: number
  readonly createdBy: UserId
  readonly note: string | null
}

/**
 * The workspace row. `settings` holds the declared settings only, each missing or invalid stored
 * value read as its default; internal entries such as the `vapid` keys never reach this port.
 */
export interface WorkspaceRecord {
  readonly name: string
  readonly logoFileId: FileId | null
  readonly settings: WorkspaceSettings
  readonly signupPolicy: SignupPolicy
  readonly searchConfig: string
}

export interface WorkspaceChanges {
  readonly name?: string
  /**
   * Merged into the stored settings JSON key by key; keys it lacks, such as the internal `vapid`
   * entry, are kept, and `vapid` is never written from here.
   */
  readonly settings?: WorkspaceSettings
  readonly signupPolicy?: SignupPolicy
  readonly searchConfig?: Workspace["searchConfig"]
}

/** The Better Auth user, its credential, its entity, profile and membership. */
export interface AccountInsert {
  readonly userId: UserId
  readonly name: string
  /** Already normalized. */
  readonly email: string
  readonly passwordHash: string
  readonly timezone: string
  readonly locale: Locale | null
  readonly role: WorkspaceRole
  readonly invitedBy: UserId | null
}

export interface LockedMember {
  readonly role: WorkspaceRole
  readonly deactivatedAt: Date | null
  readonly email: string
}

/** A type alias, not an interface, so the trail's `diff` accepts it as a record. */
export type ProfileRecord = {
  readonly displayName: string
  readonly title: string | null
  readonly timezone: string
  readonly locale: string | null
  readonly editorSourceMode: boolean
  readonly editorVimKeys: boolean
}

/** A type alias, not an interface, so the trail's `diff` accepts it as a record. */
export type TeamRecord = {
  readonly name: string
  readonly slug: string
}

export interface NewTeam {
  readonly id: TeamId
  readonly name: string
  readonly slug: string
  readonly createdBy: UserId
}

export interface AccountRecord {
  readonly email: string
  readonly twoFactorEnabled: boolean | null
  readonly displayName: string
  readonly title: string | null
  readonly timezone: string
  readonly locale: string | null
  readonly role: WorkspaceRole
  readonly editorSourceMode: boolean
  readonly editorVimKeys: boolean
}

export interface MemberRecord {
  readonly userId: UserId
  readonly email: string
  readonly twoFactorEnabled: boolean | null
  readonly displayName: string
  readonly title: string | null
  readonly lastSeenAt: Date | null
  readonly deactivatedAt: Date | null
  readonly role: WorkspaceRole
  readonly joinedAt: Date
}

export interface SessionMember {
  readonly role: WorkspaceRole
  readonly deactivatedAt: Date | null
  readonly twoFactorEnabled: boolean | null
}

// --- Ports -------------------------------------------------------------------

export interface IdentityStoreShape {
  /**
   * Serializes first-run setup. Must run inside `Transactions.withTransaction`; takes a
   * transaction-scoped advisory lock.
   */
  readonly lockSetup: () => Effect.Effect<void>
  readonly workspaceExists: () => Effect.Effect<boolean>
  readonly insertWorkspace: (workspace: {
    readonly name: string
    readonly settings: WorkspaceSettings
  }) => Effect.Effect<void>
  /**
   * Must run inside `Transactions.withTransaction`; takes `FOR UPDATE`. `undefined` when the
   * workspace is not set up.
   */
  readonly lockWorkspace: () => Effect.Effect<WorkspaceRecord | undefined>
  /** Applies the changes and stamps `updatedAt`. */
  readonly updateWorkspace: (changes: WorkspaceChanges) => Effect.Effect<void>
  /** Recomputes every entity's search vector (after a text-search configuration change). */
  readonly refreshSearchVectors: () => Effect.Effect<void>

  /** Fails with `UniqueViolation` only when the email is already taken. */
  readonly insertAccount: (account: AccountInsert) => Effect.Effect<void, UniqueViolation>
  /** Normalized email lookup. */
  readonly findUserByEmail: (
    email: string,
  ) => Effect.Effect<{ readonly id: UserId; readonly email: string } | undefined>
  readonly findMemberRole: (userId: UserId) => Effect.Effect<WorkspaceRole | undefined>
  /** Must run inside `Transactions.withTransaction`; takes `FOR UPDATE`. */
  readonly lockMember: (userId: UserId) => Effect.Effect<LockedMember | undefined>
  readonly updateMemberRole: (userId: UserId, role: WorkspaceRole) => Effect.Effect<void>
  /** Sets `deactivatedAt` and drops the iCal feed token. */
  readonly deactivateProfile: (userId: UserId, at: Date) => Effect.Effect<void>
  readonly reactivateProfile: (userId: UserId) => Effect.Effect<void>
  readonly deletePushSubscriptions: (userId: UserId) => Effect.Effect<void>
  /** Every session of the user. */
  readonly deleteSessions: (userId: UserId) => Effect.Effect<void>
  readonly deleteSession: (sessionId: string) => Effect.Effect<void>
  /** Records a use of the session now and extends it to the provider's maximum lifetime. */
  readonly touchSession: (sessionId: string) => Effect.Effect<void>
  /** Drops the TOTP secret and clears `twoFactorEnabled`. */
  readonly deleteTwoFactor: (userId: UserId) => Effect.Effect<void>
  /** A Better Auth password-reset verification row. */
  readonly insertResetToken: (token: {
    readonly identifier: string
    readonly userId: string
    readonly expiresAt: Date
  }) => Effect.Effect<void>
  readonly findProfile: (userId: UserId) => Effect.Effect<ProfileRecord | undefined>
  readonly updateProfile: (userId: UserId, changes: UpdateProfileInput) => Effect.Effect<void>
  readonly updateEditorPrefs: (userId: UserId, prefs: EditorPrefsInput) => Effect.Effect<void>
  /** Renames the auth user and the user's entity. */
  readonly renameUser: (userId: UserId, name: string) => Effect.Effect<void>

  /** The ids among `ids` that exist. */
  readonly listExistingTeams: (ids: ReadonlyArray<TeamId>) => Effect.Effect<ReadonlyArray<TeamId>>
  /** The ids among `ids` that exist. */
  readonly listExistingProjects: (
    ids: ReadonlyArray<ProjectId>,
  ) => Effect.Effect<ReadonlyArray<ProjectId>>
  readonly insertInvite: (invite: NewInvite) => Effect.Effect<InviteRecord>
  /** Must run inside `Transactions.withTransaction`; takes `FOR UPDATE`. */
  readonly lockInvite: (id: InviteId) => Effect.Effect<InviteRecord | undefined>
  /** Must run inside `Transactions.withTransaction`; takes `FOR UPDATE`. */
  readonly lockInviteByTokenHash: (tokenHash: string) => Effect.Effect<InviteRecord | undefined>
  readonly revokeInvite: (id: InviteId, at: Date) => Effect.Effect<void>
  /** Revokes the invites `userId` created that are neither revoked, expired nor used up. */
  readonly revokePendingInvitesBy: (userId: UserId, at: Date) => Effect.Effect<void>
  readonly incrementInviteUse: (id: InviteId) => Effect.Effect<void>
  /** Adds the user to each team as a member; existing memberships stay. */
  readonly addTeamMemberships: (
    userId: UserId,
    teamIds: ReadonlyArray<TeamId>,
  ) => Effect.Effect<void>
  /** A direct user grant on a project; an existing identical grant stays. */
  readonly grantProjectAccess: (grant: {
    readonly userId: UserId
    readonly projectId: ProjectId
    readonly role: ProjectGrant["role"]
    readonly grantedBy: UserId | null
  }) => Effect.Effect<void>
  /** Owners and admins with in-app `invite_accepted` notifications enabled. */
  readonly listInviteAcceptedRecipients: () => Effect.Effect<ReadonlyArray<UserId>>

  /** Also creates the team's entity. Fails with `UniqueViolation` when the slug is taken. */
  readonly insertTeam: (team: NewTeam) => Effect.Effect<void, UniqueViolation>
  /** Must run inside `Transactions.withTransaction`; takes `FOR UPDATE`. */
  readonly lockTeam: (teamId: TeamId) => Effect.Effect<TeamRecord | undefined>
  /** Fails with `UniqueViolation` when the slug is taken. */
  readonly updateTeam: (
    teamId: TeamId,
    changes: { readonly name?: string; readonly slug?: string },
  ) => Effect.Effect<void, UniqueViolation>
  readonly renameTeamEntity: (teamId: TeamId, name: string) => Effect.Effect<void>
  readonly teamExists: (teamId: TeamId) => Effect.Effect<boolean>
  readonly findTeamRole: (teamId: TeamId, userId: UserId) => Effect.Effect<TeamRole | undefined>
  /** Whether any access entry names the team as its principal. */
  readonly teamHoldsGrants: (teamId: TeamId) => Effect.Effect<boolean>
  readonly upsertTeamMember: (member: {
    readonly teamId: TeamId
    readonly userId: UserId
    readonly role: TeamRole
  }) => Effect.Effect<void>
  /** The removed membership's role, or `undefined` when there was none. */
  readonly deleteTeamMember: (teamId: TeamId, userId: UserId) => Effect.Effect<TeamRole | undefined>
}

export class IdentityStore extends Context.Service<IdentityStore, IdentityStoreShape>()(
  "@audit/application/IdentityStore",
) {}

export interface IdentityReadsShape {
  readonly findWorkspace: () => Effect.Effect<WorkspaceRecord | undefined>
  /** The declared settings (see `WorkspaceRecord`), or `undefined` when not set up. */
  readonly findWorkspaceSettings: () => Effect.Effect<WorkspaceSettings | undefined>
  /** The signed-in person's account, profile and membership. */
  readonly findAccount: (userId: UserId) => Effect.Effect<AccountRecord | undefined>
  readonly findSessionMember: (userId: UserId) => Effect.Effect<SessionMember | undefined>
  /** Ordered by display name. */
  readonly listMembers: () => Effect.Effect<ReadonlyArray<MemberRecord>>
  /** Newest first. */
  readonly listInvites: () => Effect.Effect<ReadonlyArray<InviteRecord>>
  readonly findInviteByTokenHash: (tokenHash: string) => Effect.Effect<InviteRecord | undefined>
  /**
   * Teams the viewer can see, ordered by name, with member counts. Workspace teams are visible to
   * every member; a project's own team only to those who can see its project.
   */
  readonly listTeams: (viewer: Actor) => Effect.Effect<ReadonlyArray<Team>>
  /** Whether the team exists and the viewer can see it. */
  readonly teamVisible: (viewer: Actor, teamId: TeamId) => Effect.Effect<boolean>
  /** Ordered by display name. */
  readonly listTeamMembers: (teamId: TeamId) => Effect.Effect<ReadonlyArray<TeamMember>>
}

export class IdentityReads extends Context.Service<IdentityReads, IdentityReadsShape>()(
  "@audit/application/IdentityReads",
) {}
