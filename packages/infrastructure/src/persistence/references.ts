/**
 * Cross-references (`references`) and the entity reads behind mention and link resolution.
 */
import { ReferenceStore } from "@audit/application/references"
import { entities, events, messages, projects, references, tasks } from "@audit/db/schema"
import { actorUserId } from "@audit/domain/actor"
import type { EntityId } from "@audit/domain/ids"
import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm"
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
          .select({
            id: references.id,
            targetId: references.targetId,
            anchor: references.targetAnchor,
            title: references.targetTitle,
            snippet: references.snippet,
          })
          .from(references)
          .where(and(eq(references.sourceId, sourceId), eq(references.kind, kind)))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ ...row, targetId: row.targetId as EntityId | null })),
            ),
            Effect.orDie,
          ),

      filterVisible: (viewer, ids) =>
        entityIdsWhere(ids, visibilityCondition(viewer, sql`${entities.id}`)),

      filterFormerlyVisible: (viewer, ids) => {
        const userId = actorUserId(viewer)
        return entityIdsWhere(
          ids,
          userId === null
            ? sql`true`
            : visibleTo(userId, sql`${entities.id}`, { includeDeleted: true }),
        )
      },

      deleteRows: (ids) =>
        db
          .delete(references)
          .where(inArray(references.id, [...ids]))
          .pipe(Effect.asVoid, Effect.orDie),

      insert: (rows) =>
        db
          .insert(references)
          .values([...rows])
          .pipe(Effect.asVoid, Effect.orDie),

      updateSnippet: (id, snippet) =>
        db
          .update(references)
          .set({ snippet })
          .where(eq(references.id, id))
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

      listUnresolvedSources: (viewer, title) =>
        db
          .selectDistinct({ sourceId: references.sourceId })
          .from(references)
          .innerJoin(entities, eq(entities.id, references.sourceId))
          .where(
            and(
              isNull(references.targetId),
              inArray(references.kind, ["wikilink", "embed"]),
              sql`lower(${references.targetTitle}) = ${title.toLowerCase()}`,
              eq(entities.type, "doc"),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.sourceId as EntityId)),
            Effect.orDie,
          ),
    })
  }),
)
