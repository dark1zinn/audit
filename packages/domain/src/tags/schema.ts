/**
 * Tags: one space shared by docs and tasks. A path is `area/sub-tag`: lowercase segments of
 * letters, digits, `_` and `-`, joined by `/`, not only digits, at most 200 characters (the same
 * rule as `isTagPath` in `@audit/editor/sanitize`, which the `tag` node uses).
 */
import { Schema } from "effect"
import { EntityId, ProjectId } from "../ids.ts"

const TAG_PATH = /^[\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*$/u

/** Most characters a tag path may have. */
export const TAG_PATH_MAX = 200

/** Most tags one doc or task carries through its tag field. */
export const MAX_ENTITY_TAGS = 100

/** Whether `path` is a valid tag path. */
export const isTagPath = (path: unknown): path is string =>
  typeof path === "string" &&
  path.length <= TAG_PATH_MAX &&
  TAG_PATH.test(path) &&
  path === path.toLowerCase() &&
  /[^\d/]/.test(path)

/**
 * A tag as typed (`#Area/Sub`, `area/sub`): without its `#`, lowercased. `null` when the result is
 * no valid path.
 */
export const normalizeTag = (raw: string): string | null => {
  const path = raw.trim().replace(/^#/, "").toLowerCase()
  return isTagPath(path) ? path : null
}

export const TagPath = Schema.String.check(
  Schema.makeFilter((path: string) => isTagPath(path) || "must be a tag path like area/sub-tag"),
)
export type TagPath = typeof TagPath.Type

/**
 * A search text with its `tag:area/sub` terms taken out: `tags` are the valid paths named, `text`
 * the rest, trimmed. `tag:` terms that name no valid path stay in the text.
 */
export const parseTagQuery = (
  query: string,
): { readonly text: string; readonly tags: string[] } => {
  const tags: string[] = []
  const text = query.replace(/(^|\s)tag:(\S+)/gi, (term, space: string, raw: string) => {
    const path = normalizeTag(raw)
    if (path === null) return term
    if (!tags.includes(path)) tags.push(path)
    return space
  })
  return { text: text.trim(), tags }
}

/** One tag in the tags pane: how many docs and tasks the viewer can see carry it. */
export const TagCount = Schema.Struct({
  path: TagPath,
  docs: Schema.Int,
  tasks: Schema.Int,
})
export type TagCount = typeof TagCount.Type

/** A doc or task the viewer can see that carries a tag (or a tag nested under it). */
export const TaggedItem = Schema.Struct({
  id: EntityId,
  type: Schema.Literals(["doc", "task"]),
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  /** The project's key, for the item's URL; `null` for a space doc. */
  projectKey: Schema.NullOr(Schema.String),
  /** The task's number; `null` for a doc. */
  number: Schema.NullOr(Schema.Int),
  /** Every tag the item carries under the tag asked for. */
  tags: Schema.Array(TagPath),
  updatedAt: Schema.Date,
})
export type TaggedItem = typeof TaggedItem.Type

export const TagItemsQuery = Schema.Struct({ path: TagPath })
export type TagItemsQuery = typeof TagItemsQuery.Type

export const TagSuggestQuery = Schema.Struct({
  q: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(TAG_PATH_MAX))),
})
export type TagSuggestQuery = typeof TagSuggestQuery.Type
