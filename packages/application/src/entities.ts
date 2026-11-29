/**
 * The `entities` row every referenceable thing shares: creation, title and search text, optimistic
 * concurrency, soft deletion. Feature commands call these inside their transaction.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import type { EntityType } from "@audit/domain/entity"
import { Conflict, NotFound } from "@audit/domain/errors"
import type { EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { Context, Effect } from "effect"
import { newId } from "./shared/ids.ts"

export interface NewEntity<Id extends EntityId> {
  readonly type: EntityType
  /** Pre-generated id (see `newId`), so the type row can share it. */
  readonly id?: Id
  readonly title: string
  readonly searchText?: string
  /** The access parent: board for a task, project for a board, channel for a message... */
  readonly parentId?: EntityId | null
  readonly projectId?: ProjectId | null
  readonly restricted?: boolean
}

/** The row `EntityStore.create` inserts: `NewEntity` with its id and creator resolved. */
export interface EntityInsert extends Omit<NewEntity<EntityId>, "id"> {
  readonly id: EntityId
  readonly createdBy: UserId | null
}

export const createEntity = <Id extends EntityId>(input: NewEntity<Id>) =>
  Effect.gen(function* () {
    const store = yield* EntityStore
    const actor = yield* CurrentActor
    const id = input.id ?? (yield* newId<Id>())
    yield* store.create({ ...input, id, createdBy: actorUserId(actor) })
    return id
  })

export interface EntityRow {
  readonly id: EntityId
  readonly type: EntityType
  readonly title: string
  readonly parentId: EntityId | null
  readonly projectId: ProjectId | null
  readonly restricted: boolean
  readonly version: number
  readonly createdBy: string | null
}

export interface EntityChanges {
  readonly title?: string
  readonly searchText?: string
  readonly parentId?: EntityId | null
  readonly projectId?: ProjectId | null
  readonly restricted?: boolean
}

export interface EntityStoreShape {
  readonly create: (entity: EntityInsert) => Effect.Effect<void>
  /**
   * The live entity `id` of `type`, or `undefined`. Must run inside
   * `Transactions.withTransaction`; takes `FOR UPDATE`.
   */
  readonly lock: (id: EntityId, type: EntityType) => Effect.Effect<EntityRow | undefined>
  /** Applies changes, bumps the version and returns the new version. */
  readonly touch: (id: EntityId, changes: EntityChanges) => Effect.Effect<number>
  /** Sets `deletedAt` and bumps the version. */
  readonly softDelete: (id: EntityId) => Effect.Effect<void>
  /**
   * Soft-deletes the entity and every live entity below it along `parent_id` (subtasks, child
   * docs, comments, files), stamping all of them with `at` and bumping their versions.
   */
  readonly softDeleteTree: (id: EntityId, at: Date) => Effect.Effect<void>
}

export class EntityStore extends Context.Service<EntityStore, EntityStoreShape>()(
  "@audit/application/EntityStore",
) {}

/** Loads a live entity of `type` with a row lock, or fails with NotFound. */
export const lockEntity = (id: EntityId, type: EntityType) =>
  Effect.gen(function* () {
    const store = yield* EntityStore
    const row = yield* store.lock(id, type)
    if (row === undefined) return yield* new NotFound({ entity: type, id })
    return row
  })

/**
 * Optimistic concurrency: fails with Conflict when the client edited an older version.
 * `current` lets the client show both versions to merge.
 */
export const checkVersion = (row: EntityRow, expected: number | undefined, current?: unknown) =>
  expected === undefined || expected === row.version
    ? Effect.void
    : Effect.fail(
        new Conflict({
          message: `This ${row.type} changed since you loaded it`,
          current: current ?? { version: row.version },
        }),
      )

/** Applies changes, bumps the version and returns the new version. */
export const touchEntity = (id: EntityId, changes: EntityChanges = {}) =>
  Effect.gen(function* () {
    const store = yield* EntityStore
    return yield* store.touch(id, changes)
  })

/** Soft delete; a purge job removes rows after the retention window. */
export const softDeleteEntity = (id: EntityId) =>
  Effect.gen(function* () {
    const store = yield* EntityStore
    yield* store.softDelete(id)
  })

/**
 * Soft-deletes an entity together with everything that hangs off it, under one timestamp: its
 * comments and attachments disappear with it, and the purge later removes the whole tree at once.
 */
export const softDeleteTree = (id: EntityId, at: Date) =>
  Effect.gen(function* () {
    const store = yield* EntityStore
    yield* store.softDeleteTree(id, at)
  })
