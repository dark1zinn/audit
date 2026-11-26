/**
 * Cross-references (`references`) and the entity reads behind mention and link resolution.
 */
import { ReferenceStore } from "@audit/application/references"
import { entities, events, messages, projects, references, tasks } from "@audit/db/schema"
import { actorUserId } from "@audit/domain/actor"
import type { EntityId } from "@audit/domain/ids"
import { and, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibleTo } from "./access.ts"
import { visibilityCondition } from "./authz.ts"

export const ReferenceStoreLive = Layer.effect(
  ReferenceStore,
  Effect.gen(function* () {
    const db = yield* Db

    const entityIdsWhere = (ids: ReadonlyArray<EntityId>, condition: SQL | undefined) =>
      db
        .select({ id: entities.id })
        .from(entities)
        .where(and(inArray(entities.id, ids), condition))
        .pipe(
          Effect.map((rows) => rows.map((row) => row.id as EntityId)),
          Effect.orDie,
        )

    return ReferenceStore.of({
      listTargets: (sourceId, kind) =>
        db
          .select({ targetId: references.targetId, snippet: references.snippet })
          .from(references)
          .where(and(eq(references.sourceId, sourceId), eq(references.kind, kind)))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ targetId: row.targetId as EntityId, snippet: row.snippet })),
            ),
            Effect.orDie,
          ),

      filterVisible: (viewer, ids) =>
        entityIdsWhere(ids, visibilityCondition(viewer, sql`${entities.id}`)),

      filterVisibleOrDeleted: (viewer, ids) =>
        entityIdsWhere(
          ids,
          or(visibilityCondition(viewer, sql`${entities.id}`), isNotNull(entities.deletedAt)),
        ),

      filterFormerlyVisible: (viewer, ids) => {
        const userId = actorUserId(viewer)
        return entityIdsWhere(
          ids,
          userId === null
            ? sql`true`
            : visibleTo(userId, sql`${entities.id}`, { includeDeleted: true }),
        )
      },

      deleteTargets: (sourceId, kind, targetIds) =>
        db
          .delete(references)
          .where(
            and(
              eq(references.sourceId, sourceId),
              eq(references.kind, kind),
              inArray(references.targetId, targetIds),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),

      insert: (rows) =>
        db
          .insert(references)
          .values([...rows])
          .pipe(Effect.asVoid, Effect.orDie),

      updateSnippet: (sourceId, targetId, kind, snippet) =>
        db
          .update(references)
          .set({ snippet })
          .where(
            and(
              eq(references.sourceId, sourceId),
              eq(references.targetId, targetId),
              eq(references.kind, kind),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),

      findEntities: (ids) =>
        db
          .select({
            id: entities.id,
            type: entities.type,
            title: entities.title,
            deletedAt: entities.deletedAt,
          })
          .from(entities)
          .where(inArray(entities.id, ids))
          .pipe(
            Effect.map((rows) => rows.map((row) => ({ ...row, id: row.id as EntityId }))),
            Effect.orDie,
          ),

      findRoutes: (ids) =>
        db
          .select({
            id: entities.id,
            projectKey: projects.key,
            number: tasks.number,
            channelId: messages.channelId,
            startsAt: events.startsAt,
          })
          .from(entities)
          .leftJoin(
            projects,
            eq(
              projects.id,
              sql`coalesce(${entities.projectId}, case when ${entities.type} = 'project' then ${entities.id} end)`,
            ),
          )
          .leftJoin(tasks, eq(tasks.id, entities.id))
          .leftJoin(messages, eq(messages.id, entities.id))
          .leftJoin(events, eq(events.id, entities.id))
          .where(inArray(entities.id, ids))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                ...row,
                id: row.id as EntityId,
                channelId: row.channelId as EntityId | null,
              })),
            ),
            Effect.orDie,
          ),

      listBacklinkSources: (viewer, targetId) =>
        db
          .select({
            sourceId: references.sourceId,
            sourceType: entities.type,
            sourceTitle: entities.title,
            kind: references.kind,
            snippet: references.snippet,
            updatedAt: entities.updatedAt,
          })
          .from(references)
          .innerJoin(entities, eq(entities.id, references.sourceId))
          .where(
            and(
              eq(references.targetId, targetId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .orderBy(desc(entities.updatedAt))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ ...row, sourceId: row.sourceId as EntityId })),
            ),
            Effect.orDie,
          ),
    })
  }),
)
