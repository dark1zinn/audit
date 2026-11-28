import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Mailer } from "../notifications/mail.ts"
import { Forbidden, NotFound, Unauthorized } from "@audit/domain/errors"
import type { TeamId } from "@audit/domain/ids"
import {
  defaultWorkspaceSettings,
  type Invite,
  type InvitePreview,
  type InviteStatus,
  type Locale,
  type Me,
  type Member,
  type SignupPolicy,
  policyRequiresTwoFactor,
  type Workspace,
  type WorkspaceSettings,
} from "@audit/domain/identity/schema"
import { sha256Hex } from "../shared/tokens.ts"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { IdentityReads, type InviteRecord } from "./ports.ts"

export const inviteStatus = (row: InviteRecord, now: Date): InviteStatus => {
  if (row.revokedAt !== null) return "revoked"
  if (row.useCount >= row.maxUses) return "used"
  // Open invites (no email) from before every invite carried one no longer work.
  if (row.email === null) return "revoked"
  if (row.expiresAt <= now) return "expired"
  return "active"
}

export const toInvite = (row: InviteRecord, now: Date): Invite => ({
  id: row.id,
  email: row.email,
  role: row.role,
  teamIds: row.teamIds,
  projectGrants: row.projectGrants,
  expiresAt: row.expiresAt,
  maxUses: row.maxUses,
  useCount: row.useCount,
  revokedAt: row.revokedAt,
  createdBy: row.createdBy,
  note: row.note,
  createdAt: row.createdAt,
  status: inviteStatus(row, now),
})

/** Only the declared settings keys leave the server; `vapid` and other internal entries stay put. */
export const readSettings = (raw: unknown): WorkspaceSettings => {
  const stored = (raw ?? {}) as Partial<WorkspaceSettings>
  return {
    ...defaultWorkspaceSettings,
    ...Object.fromEntries(
      Object.keys(defaultWorkspaceSettings).flatMap((key) =>
        key in stored ? [[key, stored[key as keyof WorkspaceSettings]]] : [],
      ),
    ),
  }
}

export const setupStatus = Effect.gen(function* () {
  const reads = yield* IdentityReads
  const mailer = yield* Mailer
  const row = yield* reads.findWorkspace()
  return { needsSetup: row === undefined, emailEnabled: mailer.enabled }
})

export const getWorkspace = Effect.gen(function* () {
  const authz = yield* Authz
  yield* authz.requireCapability("workspace.settings")
  const reads = yield* IdentityReads
  const row = yield* reads.findWorkspace()
  if (row === undefined) return yield* new Forbidden({ action: "workspace", message: "Not set up" })
  return {
    name: row.name,
    ...(row.logoFileId === null ? {} : { logoFileId: row.logoFileId }),
    settings: readSettings(row.settings),
    signupPolicy: row.signupPolicy as SignupPolicy,
    searchConfig: row.searchConfig as Workspace["searchConfig"],
  } satisfies Workspace
})

export const getMe = Effect.gen(function* () {
  const reads = yield* IdentityReads
  const userId = actorUserId(yield* CurrentActor)
  if (userId === null) return yield* new Unauthorized({ message: "No user session" })
  const row = yield* reads.findAccount(userId)
  const ws = yield* reads.findWorkspace()
  if (row === undefined || ws === undefined) {
    return yield* new Unauthorized({ message: "Not a member of this workspace" })
  }
  const settings = readSettings(ws.settings)
  return {
    userId,
    email: row.email,
    displayName: row.displayName,
    title: row.title,
    role: row.role,
    timezone: row.timezone,
    locale: row.locale as Locale | null,
    twoFactorEnabled: row.twoFactorEnabled === true,
    twoFactorRequired:
      policyRequiresTwoFactor(settings.twoFactorPolicy, row.role) && row.twoFactorEnabled !== true,
    workspace: {
      name: ws.name,
      defaultLocale: settings.defaultLocale,
      defaultTheme: settings.defaultTheme,
      accentColor: settings.accentColor,
      membersCanInvite: settings.membersCanInvite,
    },
  } satisfies Me
})

/** Every member sees the directory; emails and security details only for admins. */
export const listMembers = Effect.gen(function* () {
  const reads = yield* IdentityReads
  const authz = yield* Authz
  const isAdmin = yield* authz.requireCapability("members.manage").pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
  const rows = yield* reads.listMembers()
  return rows.map((row): Member => ({
    userId: row.userId,
    email: isAdmin ? row.email : "",
    displayName: row.displayName,
    title: row.title,
    role: row.role,
    twoFactorEnabled: isAdmin ? row.twoFactorEnabled === true : false,
    joinedAt: row.joinedAt,
    lastSeenAt: isAdmin ? row.lastSeenAt : null,
    deactivatedAt: row.deactivatedAt,
  }))
})

export const listInvites = Effect.gen(function* () {
  const authz = yield* Authz
  yield* authz.requireCapability("invites.manage")
  const reads = yield* IdentityReads
  const rows = yield* reads.listInvites()
  const now = new Date()
  return rows.map((row) => toInvite(row, now))
})

/**
 * Whether the person who created an invite could still create it: an invite stops working when its
 * creator is deactivated or deleted, or loses the capability (`invites.manage` when it carries
 * team or project grants). Invites without a creator come from operators and stay valid.
 */
export const inviterStillAllowed = (invite: InviteRecord) =>
  Effect.gen(function* () {
    if (invite.createdBy === null) return true
    const authz = yield* Authz
    const role = yield* authz.workspaceRole(invite.createdBy)
    if (role === null) return false
    const hasGrants = invite.teamIds.length > 0 || invite.projectGrants.length > 0
    return yield* Effect.gen(function* () {
      yield* authz.requireCapability("invites.create")
      if (hasGrants) yield* authz.requireCapability("invites.manage")
    }).pipe(
      Effect.provideService(CurrentActor, { _tag: "user", userId: invite.createdBy, role }),
      Effect.as(true),
      Effect.catchTag("Forbidden", () => Effect.succeed(false)),
    )
  })

export const previewInvite = (token: string) =>
  Effect.gen(function* () {
    const reads = yield* IdentityReads
    const row = yield* reads.findInviteByTokenHash(sha256Hex(token))
    const ws = yield* reads.findWorkspace()
    if (
      row === undefined ||
      row.email === null ||
      ws === undefined ||
      inviteStatus(row, new Date()) !== "active" ||
      !(yield* inviterStillAllowed(row))
    ) {
      return yield* new NotFound({ entity: "invite", id: "token" })
    }
    return {
      workspaceName: ws.name,
      email: row.email,
      role: row.role,
      expiresAt: row.expiresAt,
    } satisfies InvitePreview
  })

/** Teams the caller can see: workspace teams, and the own teams of projects they can see. */
export const listTeams = Effect.gen(function* () {
  const reads = yield* IdentityReads
  return yield* reads.listTeams(yield* CurrentActor)
})

export const listTeamMembers = (teamId: TeamId) =>
  Effect.gen(function* () {
    const reads = yield* IdentityReads
    if (!(yield* reads.teamVisible(yield* CurrentActor, teamId))) {
      return yield* new NotFound({ entity: "team", id: teamId })
    }
    return yield* reads.listTeamMembers(teamId)
  })
