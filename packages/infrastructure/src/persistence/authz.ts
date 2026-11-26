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

/**
 * Stored settings field by field: a key that is missing or no longer valid (written before a
 * constraint existed, renamed since) reads as its default instead of failing every check that
 * consults the settings. Internal entries (`vapid`) are dropped.
 */
const readSettings = (stored: unknown): WorkspaceSettings => {
  const raw = (typeof stored === "object" && stored !== null ? stored : {}) as Record<
    string,
    unknown
  >
  const fields: Record<string, Schema.Top> = WorkspaceSettings.fields
  return Object.fromEntries(
    Object.entries(defaultWorkspaceSettings).map(([key, fallback]) => {
      const value = raw[key]
      const field = fields[key]
      const valid = value !== undefined && field !== undefined && Schema.is(field)(value)
      return [key, valid ? value : fallback]
    }),
  ) as WorkspaceSettings
}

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
            Effect.map(([row]) => readSettings(row?.settings)),
            Effect.orDie,
          ),
      rebuild: (scope) =>
        Effect.forEach(rebuildContainerAccess(scope), (statement) => db.execute(statement), {
          discard: true,
        }).pipe(Effect.orDie),
    })
  }),
)
