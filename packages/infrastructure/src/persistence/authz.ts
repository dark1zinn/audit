/**
 * Access data over Postgres: workspace roles, effective resource roles, entity existence and
 * visibility. The policy built on it is the application's `authzLayer`.
 */
import { AccessStore } from "@audit/application/authz"
import { entities, userProfiles, workspace, workspaceMembers } from "@audit/db/schema"
import { type Actor, actorUserId } from "@audit/domain/actor"
import type { EntityId, UserId } from "@audit/domain/ids"
import { defaultWorkspaceSettings, WorkspaceSettings } from "@audit/domain/identity/schema"
import type { ResourceRole } from "@audit/domain/roles"
import { and, eq, isNull, type SQL, sql } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import { Db } from "../database.ts"
import { rebuildContainerAccess, roleOnEntity, visibleTo } from "./access.ts"

/** SQL condition: `idColumn` is an entity `actor` can see. The system sees everything. */
export const visibilityCondition = (actor: Actor, idColumn: SQL): SQL => {
  const userId = actorUserId(actor)
  return userId === null ? sql`true` : visibleTo(userId, idColumn)
}

const decodeSettings = Schema.decodeUnknownEffect(WorkspaceSettings)

export const AccessStoreLive = Layer.effect(
  AccessStore,
  Effect.gen(function* () {
    const db = yield* Db

    return AccessStore.of({
      workspaceRole: (userId: UserId) =>
        db
          .select({ role: workspaceMembers.role })
          .from(workspaceMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, workspaceMembers.userId))
          .where(and(eq(workspaceMembers.userId, userId), isNull(userProfiles.deactivatedAt)))
          .pipe(
            Effect.map((rows) => rows[0]?.role ?? null),
            Effect.orDie,
          ),
      roleOn: (userId: UserId, entityId: EntityId) =>
        db.execute<{ role: ResourceRole }>(roleOnEntity(userId, entityId)).pipe(
          Effect.map((result) => result.rows[0]?.role ?? null),
          Effect.orDie,
        ),
      entityExists: (entityId, { includeDeleted }) =>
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
          ),
      workspaceSettings: () =>
        db
          .select({ settings: workspace.settings })
          .from(workspace)
          .pipe(
            Effect.flatMap(([row]) => {
              const stored = row?.settings
              // Stored settings predate keys added since; internal entries (`vapid`) are dropped.
              return decodeSettings({
                ...defaultWorkspaceSettings,
                ...(typeof stored === "object" && stored !== null ? stored : {}),
              })
            }),
            Effect.orDie,
          ),
      rebuild: (scope) =>
        Effect.forEach(rebuildContainerAccess(scope), (statement) => db.execute(statement), {
          discard: true,
        }).pipe(Effect.orDie),
    })
  }),
)
