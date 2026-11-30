import { type Actor, actorUserId, CurrentActor } from "@audit/domain/actor"
import { Conflict, Forbidden, NotFound } from "@audit/domain/errors"
import { type InviteId, TeamId, type UserId, UserId as UserIdSchema } from "@audit/domain/ids"
import {
  AcceptInviteInput,
  ChangeRoleInput,
  CreatedInvite,
  CreateInviteInput,
  CreateTeamInput,
  defaultWorkspaceSettings,
  EditorPrefsInput,
  PasswordResetIssued,
  RemoveTeamMemberInput,
  SetTeamMemberInput,
  SetupInput,
  UpdateProfileInput,
  UpdateTeamInput,
  UpdateWorkspaceInput,
} from "@audit/domain/identity/schema"
import { InviteId as InviteIdSchema } from "@audit/domain/ids"
import type { WorkspaceCapability } from "@audit/domain/permissions"
import { AppConfig } from "../shared/config.ts"
import { generateToken, sha256Hex } from "../shared/tokens.ts"
import { Jobs } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import { notify } from "../notifications/notify.ts"
import { inviteMailJob, sendResetPasswordEmail } from "../notifications/account-mail.ts"
import { Mailer } from "../notifications/mail.ts"
import * as Command from "../command.ts"
import { diff, emit, nothingChanged, record } from "../trail.ts"
import { checkTimezone, createAccount, normalizeEmail } from "./accounts.ts"
import { inviterStillAllowed, inviteStatus, toInvite } from "./queries.ts"
import { resetIdentifier } from "./reset-token.ts"
import { newId } from "../shared/ids.ts"
import { assertPasswordAllowed } from "../admin/passwords.ts"
import { IdentityStore } from "./ports.ts"

const requireCapability = (capability: WorkspaceCapability) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability(capability)
  })

const currentUserId = Effect.gen(function* () {
  const userId = actorUserId(yield* CurrentActor)
  if (userId === null) {
    return yield* new Forbidden({ action: "user", message: "Only people can do this" })
  }
  return userId
})

const memberEvent = (userId: UserId, actorId: UserId | null) =>
  emit({
    _tag: "MembersChanged",
    userId,
    entityId: userId,
    projectId: null,
    actorId,
    version: null,
  })

const loadMember = (userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* IdentityStore
    const member = yield* store.lockMember(userId)
    if (member === undefined) return yield* new NotFound({ entity: "member", id: userId })
    return member
  })

/** The host's system actor and the owner outrank admins; admins outrank members and guests. */
const outranksAdmins = (actor: Actor) => actor._tag === "system" || actor.role === "owner"

/** Only the owner manages an admin, so one admin cannot take over another admin's account. */
const guardOutranks = (target: { readonly role: string }, action: string) =>
  Effect.gen(function* () {
    if (target.role === "admin" && !outranksAdmins(yield* CurrentActor)) {
      return yield* new Forbidden({ action, message: "Only the owner can manage an admin" })
    }
  })

/**
 * Owners are only changed by ownership transfer; nobody manages themselves here; the actor must
 * outrank the target.
 */
const guardManageable = (target: { readonly role: string }, targetId: UserId, action: string) =>
  Effect.gen(function* () {
    const actorId = actorUserId(yield* CurrentActor)
    if (actorId === targetId) {
      return yield* new Forbidden({ action, message: "You cannot do this to your own account" })
    }
    if (target.role === "owner") {
      return yield* new Forbidden({ action, message: "The owner cannot be changed this way" })
    }
    yield* guardOutranks(target, action)
  })

// --- Setup and invites ------------------------------------------------------

/**
 * First run: creates the workspace and its owner. The server checks the setup token first. The
 * breach check runs before the transaction because the lookup may go over the network.
 */
export const completeSetup = Command.make("workspace.setup", {
  input: SetupInput,
  output: UserIdSchema,
  authorize: (input) => assertPasswordAllowed(input.password),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      yield* store.lockSetup()
      if (yield* store.workspaceExists()) {
        return yield* new Conflict({ message: "The workspace is already set up" })
      }
      yield* store.insertWorkspace({
        name: input.workspaceName,
        settings: { ...defaultWorkspaceSettings, defaultLocale: input.locale ?? "en" },
      })
      yield* record({ action: "workspace.created", details: { name: input.workspaceName } })
      return yield* createAccount({
        name: input.name,
        email: input.email,
        password: input.password,
        role: "owner",
        invitedBy: null,
        ...(input.locale === undefined ? {} : { locale: input.locale }),
        ...(input.timezone === undefined ? {} : { timezone: input.timezone }),
      })
    }),
})

const DAY_HOURS = 24

export const createInvite = Command.make("invite.create", {
  input: CreateInviteInput,
  output: CreatedInvite,
  // The output carries the invite link, a bearer token: it must not be stored for replay. A retry
  // creates a second invite for the same email; only one can be accepted, since the first
  // acceptance takes the address.
  idempotent: false,
  authorize: (input) =>
    Effect.gen(function* () {
      yield* requireCapability("invites.create")
      const hasGrants = (input.teamIds?.length ?? 0) > 0 || (input.projectGrants?.length ?? 0) > 0
      if (hasGrants) yield* requireCapability("invites.manage")
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const config = yield* AppConfig
      const createdBy = yield* currentUserId
      const teamIds = input.teamIds ?? []
      const projectGrants = input.projectGrants ?? []
      if (teamIds.length > 0) {
        const found = yield* store.listExistingTeams(teamIds)
        if (found.length !== new Set(teamIds).size) {
          return yield* new NotFound({ entity: "team", id: teamIds.join(",") })
        }
      }
      if (projectGrants.length > 0) {
        const ids = projectGrants.map((g) => g.projectId)
        const found = yield* store.listExistingProjects(ids)
        if (found.length !== new Set(ids).size) {
          return yield* new NotFound({ entity: "project", id: ids.join(",") })
        }
      }
      const token = generateToken()
      const expiresAt = new Date(Date.now() + (input.expiresInHours ?? 7 * DAY_HOURS) * 3_600_000)
      const email = normalizeEmail(input.email)
      const row = yield* store.insertInvite({
        tokenHash: sha256Hex(token),
        email,
        role: input.role,
        teamIds,
        projectGrants,
        expiresAt,
        maxUses: 1,
        createdBy,
        note: input.note ?? null,
      })
      const invite = toInvite(row, new Date())
      yield* record({
        action: "invite.created",
        details: {
          inviteId: invite.id,
          email: invite.email,
          role: invite.role,
          teamIds,
          projectGrants,
          expiresAt: expiresAt.toISOString(),
          maxUses: invite.maxUses,
        },
      })
      yield* emit({
        _tag: "InvitesChanged",
        entityId: null,
        projectId: null,
        actorId: createdBy,
        version: null,
      })
      const url = new URL(`/join/${token}`, config.url).toString()
      if ((yield* Mailer).enabled) {
        const jobs = yield* Jobs
        yield* jobs.enqueue(inviteMailJob, { email, url })
      }
      return { invite, url }
    }),
})

export const revokeInvite = Command.make("invite.revoke", {
  input: InviteIdSchema,
  output: Schema.Void,
  authorize: () => requireCapability("invites.create"),
  run: (inviteId: InviteId) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const actorId = yield* currentUserId
      const authz = yield* Authz
      const row = yield* store.lockInvite(inviteId)
      if (row === undefined) return yield* new NotFound({ entity: "invite", id: inviteId })
      if (row.createdBy !== actorId) yield* authz.requireCapability("invites.manage")
      if (row.revokedAt !== null) return
      yield* store.revokeInvite(inviteId, new Date())
      yield* record({ action: "invite.revoked", details: { inviteId } })
      yield* emit({
        _tag: "InvitesChanged",
        entityId: null,
        projectId: null,
        actorId,
        version: null,
      })
    }),
})

/**
 * Runs as the system actor: the person accepting has no account yet. The breach check runs before
 * the transaction because the lookup may go over the network.
 */
export const acceptInvite = Command.make("invite.accept", {
  input: AcceptInviteInput,
  output: UserIdSchema,
  authorize: (input) => assertPasswordAllowed(input.password),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const authz = yield* Authz
      const row = yield* store.lockInviteByTokenHash(sha256Hex(input.token))
      if (
        row === undefined ||
        row.email === null ||
        inviteStatus(row, new Date()) !== "active" ||
        !(yield* inviterStillAllowed(row))
      ) {
        return yield* new NotFound({ entity: "invite", id: "token" })
      }
      const userId = yield* createAccount({
        name: input.name,
        email: row.email,
        password: input.password,
        role: row.role,
        invitedBy: row.createdBy,
        ...(input.locale === undefined ? {} : { locale: input.locale }),
        ...(input.timezone === undefined ? {} : { timezone: input.timezone }),
      })
      if (row.teamIds.length > 0) {
        yield* store.addTeamMemberships(userId, row.teamIds)
      }
      for (const grant of row.projectGrants) {
        yield* store.grantProjectAccess({
          userId,
          projectId: grant.projectId,
          role: grant.role,
          grantedBy: row.createdBy,
        })
      }
      yield* store.incrementInviteUse(row.id)
      yield* authz.rebuild({ userId })
      yield* record({
        action: "invite.accepted",
        entityId: userId,
        entityType: "user",
        details: { inviteId: row.id, teamIds: row.teamIds, projectGrants: row.projectGrants },
      })
      yield* emit({
        _tag: "InvitesChanged",
        entityId: null,
        projectId: null,
        actorId: userId,
        version: null,
      })
      const admins = yield* store.listInviteAcceptedRecipients()
      for (const admin of admins) {
        yield* notify({
          userId: admin,
          kind: "invite_accepted",
          entityId: userId,
          projectId: null,
          actorId: userId,
          payload: { title: input.name },
          groupKey: `invite_accepted:${userId}`,
        })
      }
      return userId
    }),
})

// --- Members ----------------------------------------------------------------

export const changeRole = Command.make("member.role_changed", {
  input: ChangeRoleInput,
  output: Schema.Void,
  authorize: () => requireCapability("members.manage"),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const authz = yield* Authz
      const member = yield* loadMember(input.userId)
      yield* guardManageable(member, input.userId, "member.role_changed")
      const actor = yield* CurrentActor
      if (member.role === input.role) return
      yield* store.updateMemberRole(input.userId, input.role)
      yield* authz.rebuild({ userId: input.userId })
      yield* record({
        action: "member.role_changed",
        entityId: input.userId,
        entityType: "user",
        diff: { role: [member.role, input.role] },
      })
      yield* memberEvent(input.userId, actorUserId(actor))
    }),
})

const revokeAllSessions = (userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* IdentityStore
    yield* store.deleteSessions(userId)
  })

export const deactivateMember = Command.make("member.deactivated", {
  input: UserIdSchema,
  output: Schema.Void,
  authorize: () => requireCapability("members.manage"),
  run: (userId) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const member = yield* loadMember(userId)
      yield* guardManageable(member, userId, "member.deactivated")
      if (member.deactivatedAt !== null) return
      const now = new Date()
      yield* store.deactivateProfile(userId, now)
      yield* store.revokePendingInvitesBy(userId, now)
      yield* store.deletePushSubscriptions(userId)
      yield* revokeAllSessions(userId)
      yield* record({ action: "member.deactivated", entityId: userId, entityType: "user" })
      yield* memberEvent(userId, actorUserId(yield* CurrentActor))
    }),
})

export const reactivateMember = Command.make("member.reactivated", {
  input: UserIdSchema,
  output: Schema.Void,
  authorize: () => requireCapability("members.manage"),
  run: (userId) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const member = yield* loadMember(userId)
      yield* guardOutranks(member, "member.reactivated")
      if (member.deactivatedAt === null) return
      yield* store.reactivateProfile(userId)
      yield* record({ action: "member.reactivated", entityId: userId, entityType: "user" })
      yield* memberEvent(userId, actorUserId(yield* CurrentActor))
    }),
})

export const revokeSessions = Command.make("member.sessions_revoked", {
  input: UserIdSchema,
  output: Schema.Void,
  authorize: () => requireCapability("members.manage"),
  run: (userId) =>
    Effect.gen(function* () {
      const member = yield* loadMember(userId)
      const self = actorUserId(yield* CurrentActor) === userId
      if (member.role === "owner" && !self) {
        yield* requireCapability("workspace.transfer")
      }
      if (!self) yield* guardOutranks(member, "member.sessions_revoked")
      yield* revokeAllSessions(userId)
      yield* memberEvent(userId, actorUserId(yield* CurrentActor))
      yield* record({ action: "member.sessions_revoked", entityId: userId, entityType: "user" })
    }),
})

export const resetTwoFactor = Command.make("member.two_factor_reset", {
  input: UserIdSchema,
  output: Schema.Void,
  authorize: () => requireCapability("members.manage"),
  run: (userId) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const member = yield* loadMember(userId)
      yield* guardManageable(member, userId, "member.two_factor_reset")
      yield* store.deleteTwoFactor(userId)
      yield* revokeAllSessions(userId)
      yield* record({ action: "member.two_factor_reset", entityId: userId, entityType: "user" })
      yield* memberEvent(userId, actorUserId(yield* CurrentActor))
    }),
})

const RESET_LINK_HOURS = 24

/**
 * One-time password reset for a member, using Better Auth's reset-password token. With email the
 * link goes only to the member, so whoever asked never holds it; without email only the owner
 * may ask, and gets the link to share privately.
 */
export const createPasswordResetLink = Command.make("member.password_reset_link_created", {
  input: UserIdSchema,
  output: PasswordResetIssued,
  // The output may carry the reset link, a bearer token: it must not be stored for replay.
  idempotent: false,
  authorize: () => requireCapability("members.manage"),
  run: (userId) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const config = yield* AppConfig
      const mailer = yield* Mailer
      const member = yield* loadMember(userId)
      yield* guardManageable(member, userId, "member.password_reset_link_created")
      if (!mailer.enabled && !outranksAdmins(yield* CurrentActor)) {
        return yield* new Forbidden({
          action: "member.password_reset_link_created",
          message: "Without email, only the owner can create password reset links",
        })
      }
      const token = generateToken(24)
      const expiresAt = new Date(Date.now() + RESET_LINK_HOURS * 3_600_000)
      yield* store.insertResetToken({ identifier: resetIdentifier(token), userId, expiresAt })
      const delivery = mailer.enabled ? "email" : "link"
      yield* record({
        action: "member.password_reset_link_created",
        entityId: userId,
        entityType: "user",
        details: { delivery },
      })
      const url = new URL(`/reset-password?token=${token}`, config.url).toString()
      if (delivery === "link") return { _tag: "Link" as const, url, expiresAt }
      yield* sendResetPasswordEmail({ userId, email: member.email, url })
      return { _tag: "Emailed" as const, expiresAt }
    }),
})

// --- Profile and workspace ---------------------------------------------------

export const updateProfile = Command.make("profile.updated", {
  input: UpdateProfileInput,
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const userId = yield* currentUserId
      yield* checkTimezone(input.timezone)
      const before = yield* store.findProfile(userId)
      if (before === undefined) return yield* new NotFound({ entity: "member", id: userId })
      const changes = diff(before, input, ["displayName", "title", "timezone", "locale"])
      if (Object.keys(changes).length === 0) return
      yield* store.updateProfile(userId, input)
      if (input.displayName !== undefined) {
        yield* store.renameUser(userId, input.displayName)
      }
      yield* record({
        action: "profile.updated",
        entityId: userId,
        entityType: "user",
        diff: changes,
      })
      yield* emit({
        _tag: "ProfileUpdated",
        userId,
        entityId: userId,
        projectId: null,
        actorId: userId,
        version: null,
      })
    }),
})

/**
 * The signed-in person's own editor preferences. Stored even while the workspace has source mode
 * off, so the opt-in holds once an admin turns it on; `vimKeys` only applies in source mode.
 * No realtime event: nobody else sees these preferences.
 */
export const updateEditorPrefs = Command.make("profile.editor_updated", {
  input: EditorPrefsInput,
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const userId = yield* currentUserId
      const before = yield* store.findProfile(userId)
      if (before === undefined) return yield* new NotFound({ entity: "member", id: userId })
      const changes = diff(
        before,
        { editorSourceMode: input.sourceMode, editorVimKeys: input.vimKeys },
        ["editorSourceMode", "editorVimKeys"],
      )
      // Saving the same values writes nothing, so it leaves no audit entry.
      if (Object.keys(changes).length === 0) return yield* nothingChanged
      yield* store.updateEditorPrefs(userId, input)
      yield* record({
        action: "profile.editor_updated",
        entityId: userId,
        entityType: "user",
        diff: changes,
      })
      // Only this person's other tabs hear of it; nobody else learns their preferences changed.
      yield* emit({
        _tag: "PreferencesChanged",
        userId,
        entityId: null,
        projectId: null,
        actorId: userId,
        version: null,
      })
    }),
})

export const updateWorkspace = Command.make("workspace.updated", {
  input: UpdateWorkspaceInput,
  output: Schema.Void,
  authorize: () => requireCapability("workspace.settings"),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const before = yield* store.lockWorkspace()
      if (before === undefined) return yield* new NotFound({ entity: "workspace", id: "1" })
      const changes = diff(
        {
          name: before.name,
          settings: before.settings,
          signupPolicy: before.signupPolicy,
          searchConfig: before.searchConfig,
        },
        input,
        ["name", "settings", "signupPolicy", "searchConfig"],
      )
      if (Object.keys(changes).length === 0) return
      // Settings are merged key by key; the internal `vapid` entry is never written from here.
      yield* store.updateWorkspace(input)
      if (input.searchConfig !== undefined && input.searchConfig !== before.searchConfig) {
        // Recompute every search vector with the new text-search configuration.
        yield* store.refreshSearchVectors()
      }
      yield* record({ action: "workspace.updated", diff: changes })
      yield* emit({
        _tag: "WorkspaceUpdated",
        entityId: null,
        projectId: null,
        actorId: actorUserId(yield* CurrentActor),
        version: null,
      })
    }),
})

// --- Teams ------------------------------------------------------------------

const teamsEvent = (kind: "created" | "updated" | "membership_changed") =>
  Effect.gen(function* () {
    yield* emit({
      _tag: "TeamsChanged",
      entityId: null,
      kind,
      projectId: null,
      actorId: actorUserId(yield* CurrentActor),
      version: null,
    })
  })

const slugClash = () =>
  Effect.fail(new Conflict({ message: "Another team already uses this slug" }))

export const createTeam = Command.make("team.created", {
  input: CreateTeamInput,
  output: TeamId,
  authorize: () => requireCapability("teams.manage"),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const createdBy = yield* currentUserId
      const teamId = yield* newId<TeamId>()
      yield* store
        .insertTeam({ id: teamId, name: input.name, slug: input.slug, createdBy })
        .pipe(Effect.catchTag("UniqueViolation", slugClash))
      yield* record({
        action: "team.created",
        entityId: teamId,
        entityType: "team",
        details: input,
      })
      yield* teamsEvent("created")
      return teamId
    }),
})

export const updateTeam = Command.make("team.updated", {
  input: UpdateTeamInput,
  output: Schema.Void,
  authorize: () => requireCapability("teams.manage"),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const before = yield* store.lockTeam(input.teamId)
      if (before === undefined) return yield* new NotFound({ entity: "team", id: input.teamId })
      const { teamId, ...changes } = input
      const changed = diff(before, changes, ["name", "slug"])
      if (Object.keys(changed).length === 0) return
      yield* store.updateTeam(teamId, changes).pipe(Effect.catchTag("UniqueViolation", slugClash))
      if (changes.name !== undefined) {
        yield* store.renameTeamEntity(teamId, changes.name)
      }
      yield* record({ action: "team.updated", entityId: teamId, entityType: "team", diff: changed })
      yield* teamsEvent("updated")
    }),
})

/** Owners and admins hold `teams.manage`; team leads do not. */
const canManageTeams = Effect.gen(function* () {
  const authz = yield* Authz
  return yield* authz.requireCapability("teams.manage").pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
})

/** Admins manage every team; a team lead manages their own team's members. */
const authorizeTeamMembership = (teamId: TeamId) =>
  Effect.gen(function* () {
    if (yield* canManageTeams) return
    const userId = yield* currentUserId
    const store = yield* IdentityStore
    const role = yield* store.findTeamRole(teamId, userId)
    if (role !== "lead") {
      return yield* new Forbidden({
        action: "team.members",
        message: "Only team leads and admins can change members",
      })
    }
  })

export const setTeamMember = Command.make("team.member_set", {
  input: SetTeamMemberInput,
  output: Schema.Void,
  authorize: (input) => authorizeTeamMembership(input.teamId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const authz = yield* Authz
      const manager = yield* canManageTeams
      if (!(yield* store.teamExists(input.teamId))) {
        return yield* new NotFound({ entity: "team", id: input.teamId })
      }
      const memberRole = yield* store.findMemberRole(input.userId)
      if (memberRole === undefined) {
        return yield* new NotFound({ entity: "member", id: input.userId })
      }
      const before = yield* store.findTeamRole(input.teamId, input.userId)
      if (before === input.role) return
      const holdsGrants = yield* store.teamHoldsGrants(input.teamId)
      const addsGuest = before === undefined && memberRole === "guest"
      const promotes = input.role === "lead" && before !== "lead"
      if (!manager && holdsGrants && (addsGuest || promotes)) {
        return yield* new Forbidden({
          action: "team.members",
          message: "Only admins can add guests or leads to a team that holds grants",
        })
      }
      yield* store.upsertTeamMember(input)
      yield* authz.rebuild({ userId: input.userId })
      yield* record({
        action: before === undefined ? "team.member_added" : "team.member_role_changed",
        entityId: input.teamId,
        entityType: "team",
        diff: { [input.userId]: [before ?? null, input.role] },
      })
      yield* teamsEvent("membership_changed")
    }),
})

export const removeTeamMember = Command.make("team.member_removed", {
  input: RemoveTeamMemberInput,
  output: Schema.Void,
  authorize: (input) => authorizeTeamMembership(input.teamId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* IdentityStore
      const authz = yield* Authz
      const removed = yield* store.deleteTeamMember(input.teamId, input.userId)
      if (removed === undefined) {
        return yield* new NotFound({ entity: "team member", id: input.userId })
      }
      yield* authz.rebuild({ userId: input.userId })
      yield* record({
        action: "team.member_removed",
        entityId: input.teamId,
        entityType: "team",
        diff: { [input.userId]: [removed, null] },
      })
      yield* teamsEvent("membership_changed")
    }),
})
