/**
 * Admin reads: the overview, storage, email status, and the access review (who can reach an
 * entity, and what one person can reach). The access review uses the same grant tables that
 * `access.ts` materialises from; it only reads them.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { NotFound } from "@audit/domain/errors"
import type { EntityId, UserId } from "@audit/domain/ids"
import {
  defaultWorkspaceSettings,
  type SignupPolicy,
  type WorkspaceSettings,
} from "@audit/domain/identity/schema"
import { maxRole, type ResourceRole } from "@audit/domain/roles"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { fileLimits } from "../files/queries.ts"
import { Mailer } from "../notifications/mail.ts"
import { writeTrail } from "../trail.ts"
import { AdminReads, type GrantRow } from "./ports.ts"

const storageSummary = Effect.gen(function* () {
  const reads = yield* AdminReads
  const limits = yield* fileLimits
  const counts = yield* reads.countFileStates()
  return {
    usedBytes: limits.usedBytes,
    quotaBytes: limits.quotaBytes,
    uploadLimitBytes: limits.uploadLimitBytes,
    orphanedFiles: counts.orphaned,
    softDeletedFiles: counts.softDeleted,
  }
})

export const storage = Effect.gen(function* () {
  const authz = yield* Authz
  yield* authz.requireCapability("workspace.settings")
  return yield* storageSummary
})

export const emailStatus = Effect.gen(function* () {
  const authz = yield* Authz
  yield* authz.requireCapability("workspace.settings")
  const mailer = yield* Mailer
  return { enabled: mailer.enabled }
})

export const overview = Effect.gen(function* () {
  const authz = yield* Authz
  yield* authz.requireCapability("workspace.settings")
  const reads = yield* AdminReads
  const mailer = yield* Mailer

  const ws = yield* reads.findWorkspace()
  const settings: WorkspaceSettings = {
    ...defaultWorkspaceSettings,
    ...(ws?.settings as Partial<WorkspaceSettings> | undefined),
  }

  const memberIds = yield* reads.listMemberIds()
  const active =
    memberIds.length === 0
      ? []
      : (yield* reads.listActiveMemberRoles(memberIds)).map((row) => row.role)

  const pendingInvites = yield* reads.countPendingInvites(new Date())
  const trailEvents = yield* reads.countTrailEvents()

  return {
    members: active.length,
    owners: active.filter((role) => role === "owner").length,
    admins: active.filter((role) => role === "admin").length,
    pendingInvites,
    trailEvents,
    emailEnabled: mailer.enabled,
    signupPolicy: ws?.signupPolicy as SignupPolicy,
    breachedPasswordCheck: settings.breachedPasswordCheck === true,
    storage: yield* storageSummary,
  }
})

const toGrant = (row: GrantRow, source: "direct" | "team" | "role" | "inherited") => ({
  entityId: row.entityId as EntityId,
  entityTitle: row.entityTitle,
  entityType: row.entityType,
  principalType: row.principalType,
  principalId: row.principalId,
  principalRole: row.principalRole,
  role: row.role as ResourceRole,
  source,
})

/** Members the listed grants reach, each with the highest role among them. */
const reachedBy = (grants: ReadonlyArray<GrantRow>, members: ReadonlyArray<UserId>) =>
  Effect.gen(function* () {
    const reads = yield* AdminReads
    if (members.length === 0) return []
    const workspaceRoles = new Map(
      (yield* reads.listActiveMemberRoles(members)).map((row) => [row.userId, row.role]),
    )
    const teamsOf = Map.groupBy(yield* reads.listTeamMemberships(members), (row) => row.userId)
    const reached: Array<{ userId: UserId; role: ResourceRole }> = []
    for (const userId of members) {
      const workspaceRole = workspaceRoles.get(userId)
      if (workspaceRole === undefined) continue
      const teamIds = new Set((teamsOf.get(userId) ?? []).map((team) => team.teamId))
      let role: ResourceRole | null = null
      for (const grant of grants) {
        const reaches =
          grant.principalType === "user"
            ? grant.principalId === userId
            : grant.principalType === "team"
              ? grant.principalId !== null && teamIds.has(grant.principalId)
              : grant.principalRole === workspaceRole
        if (reaches) role = maxRole(role, grant.role as ResourceRole)
      }
      if (role !== null) reached.push({ userId, role })
    }
    return reached
  })

export const accessItem = (entityId: EntityId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("access.override")
    const reads = yield* AdminReads

    // The review covers only what the admin can see (project content and docs they manage, and
    // anything they were given); other people's DMs, private channels and personal calendars stay
    // hidden, so they answer NotFound like a missing entity.
    const entity = yield* reads.findLiveEntity(entityId)
    const viewerId = actorUserId(yield* CurrentActor)
    const canSee = (id: EntityId) =>
      viewerId === null
        ? Effect.succeed(true)
        : authz.roleOn(viewerId, id).pipe(Effect.map((role) => role !== null))
    const visible = entity !== undefined && (yield* canSee(entityId))
    if (!visible) return yield* new NotFound({ entity: "entity", id: entityId })
    yield* writeTrail({ action: "admin.access_inspected", entityId, entityType: "entity" })

    // Restricted entities inherit nothing; otherwise grants flow down from ancestors up to a
    // restricted one. The walk also stops at the first ancestor the viewer cannot see (an event
    // they were invited to in someone's personal calendar): its title and grants stay hidden.
    const ancestorIds: string[] = []
    let hiddenAncestor = false
    let next: string | null = entity.restricted ? null : entity.parentId
    while (next !== null) {
      const ancestor = yield* reads.findLiveEntity(next)
      if (ancestor === undefined) break
      if (!(yield* canSee(ancestor.id as EntityId))) {
        hiddenAncestor = true
        break
      }
      ancestorIds.push(ancestor.id)
      next = ancestor.restricted ? null : ancestor.parentId
    }

    const grants = yield* reads.listGrantsOn([entityId, ...ancestorIds])

    // Below a hidden ancestor, the roles people hold through it would reveal its grants, so the
    // effective list only counts the grants shown.
    const members = yield* reads.listMemberIds()
    const effective: Array<{ userId: UserId; role: ResourceRole }> = []
    if (hiddenAncestor) effective.push(...(yield* reachedBy(grants, members)))
    else if (members.length > 0) {
      const roles = new Map(
        (yield* reads.listRolesOn(members, entityId)).map((row) => [row.userId, row.role]),
      )
      for (const userId of members) {
        const role = roles.get(userId)
        if (role !== undefined) effective.push({ userId, role })
      }
    }

    return {
      entityId,
      entityTitle: entity.title,
      entityType: entity.type,
      restricted: entity.restricted,
      grants: grants.map((row) => {
        if (row.entityId !== entityId) return toGrant(row, "inherited")
        return toGrant(row, row.principalType === "user" ? "direct" : row.principalType)
      }),
      effective,
    }
  })

export const accessPerson = (userId: UserId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("access.override")
    yield* writeTrail({ action: "admin.access_inspected", entityId: userId, entityType: "user" })
    const reads = yield* AdminReads

    const workspaceRole = yield* authz.workspaceRole(userId)
    const memberTeams = yield* reads.listTeamsOf(userId)
    const teamIds = memberTeams.map((team) => team.teamId)
    const teamNames = new Map(memberTeams.map((team) => [team.teamId, team.name]))

    const grants = yield* reads.listGrantsReaching(yield* CurrentActor, {
      userId,
      teamIds,
      workspaceRole,
    })

    // A grant on an item with live children is a container grant: it flows down to them, except
    // restricted children, which inherit nothing.
    const granted = [...new Set(grants.map((row) => row.entityId))]
    let children: ReadonlyArray<{
      readonly parentId: string | null
      readonly restricted: boolean
    }> = []
    if (granted.length > 0) children = yield* reads.listLiveChildren(granted)
    const tallies = new Map<string, { total: number; restricted: number }>()
    for (const child of children) {
      if (child.parentId === null) continue
      const tally = tallies.get(child.parentId) ?? { total: 0, restricted: 0 }
      tally.total += 1
      if (child.restricted) tally.restricted += 1
      tallies.set(child.parentId, tally)
    }

    return {
      userId,
      workspaceRole,
      grants: grants.map((row) => {
        const tally = tallies.get(row.entityId) ?? { total: 0, restricted: 0 }
        return {
          ...toGrant(row, row.principalType === "user" ? "direct" : row.principalType),
          teamName:
            row.principalType === "team" && row.principalId !== null
              ? (teamNames.get(row.principalId) ?? null)
              : null,
          restricted: row.restricted,
          scope: tally.total > 0 ? ("container" as const) : ("own" as const),
          restrictedChildren: tally.restricted,
        }
      }),
    }
  })
