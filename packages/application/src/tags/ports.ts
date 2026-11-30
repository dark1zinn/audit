/**
 * Ports for tags: the `tags` and `entity_tags` rows docs and tasks share, and the visibility-
 * filtered reads behind the tags pane, tag listings and tag autocomplete.
 */
import type { Actor } from "@audit/domain/actor"
import type { EntityId } from "@audit/domain/ids"
import { Context, type Effect } from "effect"

export interface EntityTagRow {
  readonly entityId: EntityId
  readonly path: string
}

export interface TagCountRow {
  readonly path: string
  readonly docs: number
  readonly tasks: number
}

export interface TaggedRow {
  readonly id: EntityId
  readonly type: "doc" | "task"
  readonly title: string
  readonly projectId: string | null
  readonly projectKey: string | null
  readonly number: number | null
  readonly path: string
  readonly updatedAt: Date
}

export interface TagStoreShape {
  /** The tag paths `entityId` carries, sorted. */
  readonly listEntityTags: (entityId: EntityId) => Effect.Effect<ReadonlyArray<string>>
  /** The tag paths each of `entityIds` carries. */
  readonly listTagsOf: (
    entityIds: ReadonlyArray<EntityId>,
  ) => Effect.Effect<ReadonlyArray<EntityTagRow>>
  /** Adds and removes tags of `entityId`, creating the `tags` rows `add` needs. */
  readonly changeEntityTags: (
    entityId: EntityId,
    add: ReadonlyArray<string>,
    remove: ReadonlyArray<string>,
  ) => Effect.Effect<void>
  /**
   * Every tag carried by a live doc or task `viewer` can see, with how many of each carry it. Tags
   * carried only by things the viewer cannot see are left out.
   */
  readonly countTags: (viewer: Actor) => Effect.Effect<ReadonlyArray<TagCountRow>>
  /**
   * Live docs and tasks `viewer` can see carrying `path` or a tag nested under it: one row per
   * item and matching tag, most recently updated first.
   */
  readonly listTagged: (viewer: Actor, path: string) => Effect.Effect<ReadonlyArray<TaggedRow>>
  /**
   * Up to `limit` tag paths carried by something `viewer` can see that start with or contain `q`
   * (every tag for an empty `q`), prefix matches first.
   */
  readonly suggestTags: (
    viewer: Actor,
    q: string,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<string>>
}

export class TagStore extends Context.Service<TagStore, TagStoreShape>()(
  "@audit/application/TagStore",
) {}
