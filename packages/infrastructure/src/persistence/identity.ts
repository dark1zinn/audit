/**
 * Workspace, accounts, members, invites and teams (`IdentityStore`, `IdentityReads`).
 */
import {
  IdentityReads,
  IdentityStore,
  type InviteRecord,
  type MemberRecord,
  type WorkspaceRecord,
} from "@audit/application/identity/ports"
import {
  accessEntries,
  account,
  entities,
  invites,
  notificationPrefs,
  projects,
  pushSubscriptions,
  session,
  teamMembers,
  teams,
  twoFactor,
  user,
  userProfiles,
  verification,
  workspace,
  workspaceMembers,
} from "@audit/db/schema"
import type { FileId, InviteId, ProjectId, TeamId, UserId } from "@audit/domain/ids"
import type { SignupPolicy, Team, TeamMember } from "@audit/domain/identity/schema"
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm"
import { SESSION_EXPIRES_IN_SECONDS } from "../auth/better-auth.ts"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibilityCondition } from "./authz.ts"
import { uniqueViolation } from "./errors.ts"
import { mergedSettings, publicSettings } from "./workspace-settings.ts"

type InviteRow = typeof invites.$inferSelect
type WorkspaceRow = typeof workspace.$inferSelect

const toInviteRecord = (row: InviteRow): InviteRecord => ({
  id: row.id as InviteId,
  tokenHash: row.tokenHash,
  email: row.email,
  role: row.role,
  teamIds: row.teamIds as unknown as ReadonlyArray<TeamId>,
  projectGrants: row.projectGrants.map((g) => ({
    projectId: g.projectId as ProjectId,
    role: g.role,
  })),
  expiresAt: row.expiresAt,
  maxUses: row.maxUses,
  useCount: row.useCount,
  revokedAt: row.revokedAt,
  createdBy: row.createdBy as UserId | null,
  note: row.note,
  createdAt: row.createdAt,
})

const toWorkspaceRecord = (row: WorkspaceRow): WorkspaceRecord => ({
  name: row.name,
  logoFileId: row.logoFileId as FileId | null,
  settings: publicSettings(row.settings),
  signupPolicy: row.signupPolicy as SignupPolicy,
  searchConfig: row.searchConfig,
})

export const IdentityStoreLive = Layer.effect(
  IdentityStore,
  Effect.gen(function* () {
    const db = yield* Db
    return IdentityStore.of({
      lockSetup: () =>
        db
          .execute(sql`select pg_advisory_xact_lock(hashtext('audit:setup'))`)
          .pipe(Effect.asVoid, Effect.orDie),
      workspaceExists: () =>
        db
          .select({ id: workspace.id })
          .from(workspace)
          .limit(1)
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      insertWorkspace: (values) =>
        db.insert(workspace).values(values).pipe(Effect.asVoid, Effect.orDie),
      lockWorkspace: () =>
        db
          .select()
          .from(workspace)
          .for("update")
          .pipe(
            Effect.map((rows) => (rows[0] === undefined ? undefined : toWorkspaceRecord(rows[0]))),
            Effect.orDie,
          ),
      updateWorkspace: ({ settings, ...columns }) =>
        db
          .update(workspace)
          .set({
            ...columns,
            ...(settings === undefined ? {} : { settings: mergedSettings(settings) }),
            updatedAt: new Date(),
          })
          .where(eq(workspace.id, 1))
          .pipe(Effect.asVoid, Effect.orDie),
      refreshSearchVectors: () =>
        db
          .execute(sql`update entities set search_text = search_text`)
          .pipe(Effect.asVoid, Effect.orDie),

      insertAccount: (input) =>
        Effect.gen(function* () {
          const userId = input.userId
          yield* db
            .insert(user)
            .values({ id: userId, name: input.name, email: input.email, emailVerified: true })
            .pipe(Effect.catch(uniqueViolation))
          yield* db
            .insert(account)
            .values({
              accountId: userId,
              providerId: "credential",
              userId,
              password: input.passwordHash,
            })
            .pipe(Effect.orDie)
          yield* db
            .insert(entities)
            .values({ id: userId, type: "user", title: input.name })
            .pipe(Effect.orDie)
          yield* db
            .insert(userProfiles)
            .values({
              userId,
              displayName: input.name,
              timezone: input.timezone,
              locale: input.locale,
            })
            .pipe(Effect.orDie)
          yield* db
            .insert(workspaceMembers)
            .values({ userId, role: input.role, invitedBy: input.invitedBy })
            .pipe(Effect.orDie)
        }),
      findUserByEmail: (email) =>
        db
          .select({ id: user.id, email: user.email })
          .from(user)
          .where(eq(user.email, email))
          .pipe(
            Effect.map((rows) =>
              rows[0] === undefined
                ? undefined
                : { id: rows[0].id as UserId, email: rows[0].email },
            ),
            Effect.orDie,
          ),
      findMemberRole: (userId) =>
        db
          .select({ role: workspaceMembers.role })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.userId, userId))
          .pipe(
            Effect.map((rows) => rows[0]?.role),
            Effect.orDie,
          ),
      lockMember: (userId) =>
        db
          .select({
            role: workspaceMembers.role,
            deactivatedAt: userProfiles.deactivatedAt,
            email: user.email,
          })
          .from(workspaceMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, workspaceMembers.userId))
          .innerJoin(user, eq(user.id, workspaceMembers.userId))
          .where(eq(workspaceMembers.userId, userId))
          .for("update")
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      updateMemberRole: (userId, role) =>
        db
          .update(workspaceMembers)
          .set({ role })
          .where(eq(workspaceMembers.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      deactivateProfile: (userId, at) =>
        db
          .update(userProfiles)
          .set({ deactivatedAt: at, icalTokenHash: null })
          .where(eq(userProfiles.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      reactivateProfile: (userId) =>
        db
          .update(userProfiles)
          .set({ deactivatedAt: null })
          .where(eq(userProfiles.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      deletePushSubscriptions: (userId) =>
        db
          .delete(pushSubscriptions)
          .where(eq(pushSubscriptions.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      deleteSessions: (userId) =>
        db.delete(session).where(eq(session.userId, userId)).pipe(Effect.asVoid, Effect.orDie),
      deleteSession: (sessionId) =>
        db.delete(session).where(eq(session.id, sessionId)).pipe(Effect.asVoid, Effect.orDie),
      touchSession: (sessionId) =>
        db
          .update(session)
          .set({
            updatedAt: sql`now()`,
            expiresAt: sql`now() + make_interval(secs => ${SESSION_EXPIRES_IN_SECONDS})`,
          })
          .where(eq(session.id, sessionId))
          .pipe(Effect.asVoid, Effect.orDie),
      deleteTwoFactor: (userId) =>
        Effect.gen(function* () {
          yield* db.delete(twoFactor).where(eq(twoFactor.userId, userId))
          yield* db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId))
        }).pipe(Effect.orDie),
      insertResetToken: ({ identifier, userId, expiresAt }) =>
        db
          .insert(verification)
          .values({ identifier, value: userId, expiresAt })
          .pipe(Effect.asVoid, Effect.orDie),
      findProfile: (userId) =>
        db
          .select()
          .from(userProfiles)
          .where(eq(userProfiles.userId, userId))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      updateProfile: (userId, changes) =>
        db
          .update(userProfiles)
          .set(changes)
          .where(eq(userProfiles.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      updateEditorPrefs: (userId, prefs) =>
        db
          .update(userProfiles)
          .set({ editorSourceMode: prefs.sourceMode, editorVimKeys: prefs.vimKeys })
          .where(eq(userProfiles.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      renameUser: (userId, name) =>
        Effect.gen(function* () {
          yield* db.update(user).set({ name }).where(eq(user.id, userId))
          yield* db
            .update(entities)
            .set({ title: name, updatedAt: new Date() })
            .where(eq(entities.id, userId))
        }).pipe(Effect.orDie),

      listExistingTeams: (ids) =>
        db
          .select({ id: teams.id })
          .from(teams)
          .where(inArray(teams.id, [...ids]))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as TeamId)),
            Effect.orDie,
          ),
      listExistingProjects: (ids) =>
        db
          .select({ id: projects.id })
          .from(projects)
          .where(inArray(projects.id, [...ids]))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as ProjectId)),
            Effect.orDie,
          ),
      insertInvite: (invite) =>
        db
          .insert(invites)
          .values({
            ...invite,
            teamIds: [...invite.teamIds],
            projectGrants: [...invite.projectGrants],
          })
          .returning()
          .pipe(
            Effect.map((rows) => toInviteRecord(rows[0]!)),
            Effect.orDie,
          ),
      lockInvite: (id) =>
        db
          .select()
          .from(invites)
          .where(eq(invites.id, id))
          .for("update")
          .pipe(
            Effect.map((rows) => (rows[0] === undefined ? undefined : toInviteRecord(rows[0]))),
            Effect.orDie,
          ),
      lockInviteByTokenHash: (tokenHash) =>
        db
          .select()
          .from(invites)
          .where(eq(invites.tokenHash, tokenHash))
          .for("update")
          .pipe(
            Effect.map((rows) => (rows[0] === undefined ? undefined : toInviteRecord(rows[0]))),
            Effect.orDie,
          ),
      revokeInvite: (id, at) =>
        db
          .update(invites)
          .set({ revokedAt: at })
          .where(eq(invites.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      revokePendingInvitesBy: (userId, at) =>
        db
          .update(invites)
          .set({ revokedAt: at })
          .where(
            and(
              eq(invites.createdBy, userId),
              isNull(invites.revokedAt),
              gt(invites.expiresAt, at),
              lt(invites.useCount, invites.maxUses),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),
      incrementInviteUse: (id) =>
        db
          .update(invites)
          .set({ useCount: sql`${invites.useCount} + 1` })
          .where(eq(invites.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      addTeamMemberships: (userId, teamIds) =>
        db
          .insert(teamMembers)
          .values(teamIds.map((teamId) => ({ teamId, userId, role: "member" as const })))
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),
      grantProjectAccess: (grant) =>
        db
          .insert(accessEntries)
          .values({
            resourceId: grant.projectId,
            principalType: "user",
            principalId: grant.userId,
            role: grant.role,
            grantedBy: grant.grantedBy,
          })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),
      listInviteAcceptedRecipients: () =>
        db
          .select({ userId: workspaceMembers.userId })
          .from(workspaceMembers)
          .innerJoin(
            notificationPrefs,
            and(
              eq(notificationPrefs.userId, workspaceMembers.userId),
              eq(notificationPrefs.kind, "invite_accepted"),
              eq(notificationPrefs.channel, "in_app"),
              eq(notificationPrefs.enabled, true),
            ),
          )
          .where(inArray(workspaceMembers.role, ["owner", "admin"]))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.userId as UserId)),
            Effect.orDie,
          ),

      insertTeam: (team) =>
        Effect.gen(function* () {
          yield* db
            .insert(entities)
            .values({ id: team.id, type: "team", title: team.name, createdBy: team.createdBy })
            .pipe(Effect.orDie)
          yield* db
            .insert(teams)
            .values({ id: team.id, name: team.name, slug: team.slug, kind: "workspace" })
            .pipe(Effect.catch(uniqueViolation))
        }),
      lockTeam: (teamId) =>
        db
          .select()
          .from(teams)
          .where(eq(teams.id, teamId))
          .for("update")
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      updateTeam: (teamId, changes) =>
        db
          .update(teams)
          .set(changes)
          .where(eq(teams.id, teamId))
          .pipe(Effect.asVoid, Effect.catch(uniqueViolation)),
      renameTeamEntity: (teamId, name) =>
        db
          .update(entities)
          .set({ title: name, updatedAt: new Date() })
          .where(eq(entities.id, teamId))
          .pipe(Effect.asVoid, Effect.orDie),
      teamExists: (teamId) =>
        db
          .select({ id: teams.id })
          .from(teams)
          .where(eq(teams.id, teamId))
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      findTeamRole: (teamId, userId) =>
        db
          .select({ role: teamMembers.role })
          .from(teamMembers)
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
          .pipe(
            Effect.map((rows) => rows[0]?.role),
            Effect.orDie,
          ),
      teamHoldsGrants: (teamId) =>
        db
          .select({ id: accessEntries.id })
          .from(accessEntries)
          .where(
            and(eq(accessEntries.principalType, "team"), eq(accessEntries.principalId, teamId)),
          )
          .limit(1)
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      upsertTeamMember: (member) =>
        db
          .insert(teamMembers)
          .values(member)
          .onConflictDoUpdate({
            target: [teamMembers.teamId, teamMembers.userId],
            set: { role: member.role },
          })
          .pipe(Effect.asVoid, Effect.orDie),
      deleteTeamMember: (teamId, userId) =>
        db
          .delete(teamMembers)
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
          .returning({ role: teamMembers.role })
          .pipe(
            Effect.map((rows) => rows[0]?.role),
            Effect.orDie,
          ),
    })
  }),
)

export const IdentityReadsLive = Layer.effect(
  IdentityReads,
  Effect.gen(function* () {
    const db = yield* Db
    return IdentityReads.of({
      findWorkspace: () =>
        db
          .select()
          .from(workspace)
          .pipe(
            Effect.map((rows) => (rows[0] === undefined ? undefined : toWorkspaceRecord(rows[0]))),
            Effect.orDie,
          ),
      findWorkspaceSettings: () =>
        db
          .select({ settings: workspace.settings })
          .from(workspace)
          .pipe(
            Effect.map((rows) =>
              rows[0] === undefined ? undefined : publicSettings(rows[0].settings),
            ),
            Effect.orDie,
          ),
      findAccount: (userId) =>
        db
          .select({
            email: user.email,
            twoFactorEnabled: user.twoFactorEnabled,
            displayName: userProfiles.displayName,
            title: userProfiles.title,
            timezone: userProfiles.timezone,
            locale: userProfiles.locale,
            role: workspaceMembers.role,
            editorSourceMode: userProfiles.editorSourceMode,
            editorVimKeys: userProfiles.editorVimKeys,
          })
          .from(user)
          .innerJoin(userProfiles, eq(userProfiles.userId, user.id))
          .innerJoin(workspaceMembers, eq(workspaceMembers.userId, user.id))
          .where(eq(user.id, userId))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      findSessionMember: (userId) =>
        db
          .select({
            role: workspaceMembers.role,
            deactivatedAt: userProfiles.deactivatedAt,
            twoFactorEnabled: user.twoFactorEnabled,
          })
          .from(workspaceMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, workspaceMembers.userId))
          .innerJoin(user, eq(user.id, workspaceMembers.userId))
          .where(eq(workspaceMembers.userId, userId))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      listMembers: () =>
        db
          .select({
            userId: user.id,
            email: user.email,
            twoFactorEnabled: user.twoFactorEnabled,
            displayName: userProfiles.displayName,
            title: userProfiles.title,
            lastSeenAt: userProfiles.lastSeenAt,
            deactivatedAt: userProfiles.deactivatedAt,
            role: workspaceMembers.role,
            joinedAt: workspaceMembers.joinedAt,
          })
          .from(workspaceMembers)
          .innerJoin(user, eq(user.id, workspaceMembers.userId))
          .innerJoin(userProfiles, eq(userProfiles.userId, workspaceMembers.userId))
          .orderBy(asc(userProfiles.displayName))
          .pipe(
            Effect.map((rows) =>
              rows.map((row): MemberRecord => ({ ...row, userId: row.userId as UserId })),
            ),
            Effect.orDie,
          ),
      listInvites: () =>
        db
          .select()
          .from(invites)
          .orderBy(desc(invites.createdAt))
          .pipe(
            Effect.map((rows) => rows.map(toInviteRecord)),
            Effect.orDie,
          ),
      findInviteByTokenHash: (tokenHash) =>
        db
          .select()
          .from(invites)
          .where(eq(invites.tokenHash, tokenHash))
          .pipe(
            Effect.map((rows) => (rows[0] === undefined ? undefined : toInviteRecord(rows[0]))),
            Effect.orDie,
          ),
      listTeams: (viewer) =>
        db
          .select({
            id: teams.id,
            name: teams.name,
            slug: teams.slug,
            kind: teams.kind,
            projectId: teams.projectId,
            memberCount: count(teamMembers.userId),
          })
          .from(teams)
          .leftJoin(teamMembers, eq(teamMembers.teamId, teams.id))
          .where(visibilityCondition(viewer, sql`${teams.id}`))
          .groupBy(teams.id)
          .orderBy(asc(teams.name))
          .pipe(
            Effect.map((rows) =>
              rows.map((row): Team => ({
                id: row.id as TeamId,
                name: row.name,
                slug: row.slug,
                kind: row.kind,
                projectId: row.projectId as ProjectId | null,
                memberCount: row.memberCount,
              })),
            ),
            Effect.orDie,
          ),
      teamVisible: (viewer, teamId) =>
        db
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.id, teamId), visibilityCondition(viewer, sql`${teams.id}`)))
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      listTeamMembers: (teamId) =>
        db
          .select({
            userId: teamMembers.userId,
            role: teamMembers.role,
            displayName: userProfiles.displayName,
          })
          .from(teamMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, teamMembers.userId))
          .where(eq(teamMembers.teamId, teamId))
          .orderBy(asc(userProfiles.displayName))
          .pipe(
            Effect.map((rows) =>
              rows.map((row): TeamMember => ({
                userId: row.userId as UserId,
                displayName: row.displayName,
                role: row.role,
              })),
            ),
            Effect.orDie,
          ),
    })
  }),
)
