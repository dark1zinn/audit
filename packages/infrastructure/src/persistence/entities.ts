/**
 * The shared `entities` row: creation, row locks, version bumps and soft deletion.
 */
import { type EntityRow, EntityStore } from "@audit/application/entities"
import { entities } from "@audit/db/schema"
import { and, eq, isNull, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"

export const EntityStoreLive = Layer.effect(
  EntityStore,
  Effect.gen(function* () {
    const db = yield* Db
    return EntityStore.of({
      create: (entity) =>
        db
          .insert(entities)
          .values({
            id: entity.id,
            type: entity.type,
            title: entity.title,
            searchText: entity.searchText ?? "",
            parentId: entity.parentId ?? null,
            projectId: entity.projectId ?? null,
            restricted: entity.restricted ?? false,
            createdBy: entity.createdBy,
          })
          .pipe(Effect.asVoid, Effect.orDie),
      lock: (id, type) =>
        db
          .select({
            id: entities.id,
            type: entities.type,
            title: entities.title,
            parentId: entities.parentId,
            projectId: entities.projectId,
            restricted: entities.restricted,
            version: entities.version,
            createdBy: entities.createdBy,
          })
          .from(entities)
          .where(and(eq(entities.id, id), eq(entities.type, type), isNull(entities.deletedAt)))
          .for("update")
          .pipe(
            Effect.map((rows) => rows[0] as EntityRow | undefined),
            Effect.orDie,
          ),
      touch: (id, changes) =>
        db
          .update(entities)
          .set({ ...changes, updatedAt: new Date(), version: sql`${entities.version} + 1` })
          .where(eq(entities.id, id))
          .returning({ version: entities.version })
          .pipe(
            Effect.map((rows) => rows[0]!.version),
            Effect.orDie,
          ),
      softDelete: (id) =>
        db
          .update(entities)
          .set({
            deletedAt: new Date(),
            updatedAt: new Date(),
            version: sql`${entities.version} + 1`,
          })
          .where(eq(entities.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      softDeleteTree: (id, at) =>
        db
          .execute(
            sql`
              with recursive tree(id) as (
                select id from entities where id = ${id} and deleted_at is null
                union all
                select e.id from entities e join tree t on e.parent_id = t.id
                where e.deleted_at is null
              ) cycle id set is_cycle using visited
              update entities
              set deleted_at = ${at}, updated_at = ${at}, version = entities.version + 1
              where id in (select id from tree)`,
          )
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
