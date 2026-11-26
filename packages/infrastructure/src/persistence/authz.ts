/**
 * Authorization over Postgres: workspace roles, effective resource roles and visibility.
 */
import { Authz } from "@audit/application/authz"
import { entities, userProfiles, workspace, workspaceMembers } from "@audit/db/schema"
import { type Actor, actorUserId, CurrentActor } from "@audit/domain/actor"
import { Forbidden, NotFound } from "@audit/domain/errors"
import type { EntityId, UserId } from "@audit/domain/ids"
import {
  aiCapabilities,
  hasCapability,
  minimumRole,
  type ResourceAction,
  type WorkspaceCapability,
} from "@audit/domain/permissions"
import { type ResourceRole, roleAtLeast } from "@audit/domain/roles"
import { and, eq, isNull, type SQL, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { rebuildContainerAccess, roleOnEntity, visibleTo } from "./access.ts"

/** SQL condition: `idColumn` is an entity `actor` can see. The system sees everything. */
export const visibilityCondition = (actor: Actor, idColumn: SQL): SQL => {
  const userId = actorUserId(actor)
  return userId === null ? sql`true` : visibleTo(userId, idColumn)
}

export const AuthzLive = Layer.effect(
  Authz,
  Effect.gen(function* () {
    const db = yield* Db

    const workspaceRole = (userId: UserId) =>
      db
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .innerJoin(userProfiles, eq(userProfiles.userId, workspaceMembers.userId))
        .where(and(eq(workspaceMembers.userId, userId), isNull(userProfiles.deactivatedAt)))
        .pipe(
          Effect.map((rows) => rows[0]?.role ?? null),
          Effect.orDie,
        )

    const roleOn = (userId: UserId, entityId: EntityId) =>
      db.execute<{ role: ResourceRole }>(roleOnEntity(userId, entityId)).pipe(
        Effect.map((result) => result.rows[0]?.role ?? null),
        Effect.orDie,
      )

    /** `includeDeleted`: soft-deleted entities count as existing. */
    const entityExists = (entityId: EntityId, includeDeleted = false) =>
      db
        .select({ id: entities.id })
        .from(entities)
        .where(
          includeDeleted
            ? eq(entities.id, entityId)
            : and(eq(entities.id, entityId), isNull(entities.deletedAt)),
        )
        .pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        )

    const requireOn = (action: ResourceAction, entityId: EntityId) =>
      Effect.gen(function* () {
        const actor = yield* CurrentActor
        const userId = actorUserId(actor)
        if (userId === null) {
          if (yield* entityExists(entityId)) return
          return yield* new NotFound({ entity: "entity", id: entityId })
        }
        const role = yield* roleOn(userId, entityId)
        if (role === null || !(yield* entityExists(entityId))) {
          return yield* new NotFound({ entity: "entity", id: entityId })
        }
        if (!roleAtLeast(role, minimumRole(action))) {
          return yield* new Forbidden({
            action,
            message: `${action} needs the ${minimumRole(action)} role`,
          })
        }
      })

    const requireCapability = (capability: WorkspaceCapability) =>
      Effect.gen(function* () {
        const actor = yield* CurrentActor
        if (actor._tag === "system") return
        if (actor._tag === "ai" && aiCapabilities[capability] !== true) {
          return yield* new Forbidden({ action: capability, message: "Not available to the AI" })
        }
        const role = yield* workspaceRole(actorUserId(actor) as UserId)
        if (role === null || !hasCapability(role, capability)) {
          return yield* new Forbidden({
            action: capability,
            message: `${capability} is not allowed`,
          })
        }
        if (capability === "invites.create" && role === "member") {
          const [row] = yield* db
            .select({ settings: workspace.settings })
            .from(workspace)
            .pipe(Effect.orDie)
          const settings = row?.settings as { membersCanInvite?: boolean } | undefined
          if (settings?.membersCanInvite !== true) {
            return yield* new Forbidden({
              action: capability,
              message: "Members may not invite people in this workspace",
            })
          }
        }
      })

    return Authz.of({
      workspaceRole,
      roleOn,
      requireOn,
      requireCapability,
      can: (action, entityId) =>
        requireOn(action, entityId).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      couldRead: (entityId) =>
        Effect.gen(function* () {
          // `roleOn` ignores `deletedAt`, so the grants that applied before deletion still count.
          const userId = actorUserId(yield* CurrentActor)
          if (userId !== null && (yield* roleOn(userId, entityId)) === null) return false
          return yield* entityExists(entityId, true)
        }),
      rebuild: (scope) =>
        Effect.forEach(rebuildContainerAccess(scope), (statement) => db.execute(statement), {
          discard: true,
        }).pipe(Effect.orDie),
    })
  }),
)
