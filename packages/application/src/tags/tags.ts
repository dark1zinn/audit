/**
 * Tags shared by docs and tasks. Writes keep `entity_tags` in step with content in the transaction
 * that stores it; reads only ever count and list docs and tasks the caller can see, so a tag
 * carried only by hidden items answers exactly like a tag nobody uses.
 *
 * - A doc carries the `#tags` in its body and the tags in its `tags` property (a list property,
 *   Obsidian's front matter `tags`, set on import or in the properties panel).
 * - A task carries the `#tags` in its description and the tags added in its tag field, as one
 *   set: see `taskTagsAfter`.
 */
import { CurrentActor } from "@audit/domain/actor"
import type { DocProperties } from "@audit/domain/docs/schema"
import type { DocId, EntityId, ProjectId } from "@audit/domain/ids"
import {
  isTagPath,
  type TagCount,
  type TaggedItem,
  type TagItemsQuery,
  type TagSuggestQuery,
} from "@audit/domain/tags/schema"
import type { JsonNode } from "@audit/editor/json"
import { extractTags, unlinkTags } from "@audit/editor/tags"
import { Effect } from "effect"
import { loadDoc } from "../docs/read.ts"
import { emit } from "../trail.ts"
import { TagStore } from "./ports.ts"

/**
 * Makes the tags of `entityId` (in `projectId`, null for a space doc) exactly `wanted`, and
 * announces a change with `TagsChanged` so open tag views refresh.
 */
export const setEntityTags = (
  entityId: EntityId,
  projectId: ProjectId | null,
  wanted: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const store = yield* TagStore
    const current = new Set(yield* store.listEntityTags(entityId))
    const next = new Set(wanted)
    const add = [...next].filter((path) => !current.has(path))
    const remove = [...current].filter((path) => !next.has(path))
    if (add.length > 0 || remove.length > 0) {
      yield* store.changeEntityTags(entityId, add, remove)
      yield* emit({ _tag: "TagsChanged", entityId, projectId, actorId: null, version: null })
    }
    return { add, remove }
  })

/** The doc property holding tags: a `list` named `tags`, as Obsidian's front matter has it. */
export const TAGS_PROPERTY = "tags"

/** The valid tag paths in a doc's `tags` property; other types and values are ignored. */
export const propertyTags = (properties: DocProperties): string[] => {
  const property = properties[TAGS_PROPERTY]
  return property?.type === "list" ? property.value.filter((path) => isTagPath(path)) : []
}

/** Makes a live doc's tags exactly the `#tags` in `json` (its stored content) and its property. */
export const syncDocTags = (docId: DocId, json: JsonNode) =>
  Effect.gen(function* () {
    const doc = yield* loadDoc(docId)
    yield* setEntityTags(docId, doc.projectId, [
      ...extractTags(json),
      ...propertyTags(doc.properties),
    ])
  })

/**
 * A task's tags after a change, and its description after it. The description's `#tags` and the
 * tag field are one set:
 *
 * - Writing `#tag` in the description adds the tag; deleting the description's last `#tag`
 *   removes it, even when it was also added in the field.
 * - Adding a tag in the field adds it and leaves the description alone.
 * - Removing a tag in the field removes it, and its `#tag` in the description becomes plain text,
 *   so the description never shows a tag the task does not carry.
 * - When both change at once, the field's list is the final word, plus any tag the (updated)
 *   description still writes.
 *
 * `current` is what the task carries now, `before` its stored description, `description` the new
 * one (`undefined` when unchanged), `field` the field's list (`undefined` when unchanged).
 */
export const taskTagsAfter = (input: {
  readonly current: ReadonlyArray<string>
  readonly before: JsonNode | null
  readonly description: JsonNode | null | undefined
  readonly field: ReadonlyArray<string> | undefined
}): { readonly tags: ReadonlyArray<string>; readonly description: JsonNode | null | undefined } => {
  const current = new Set(input.current)
  let description = input.description
  if (input.field !== undefined) {
    const field = new Set(input.field)
    const removed = new Set([...current].filter((path) => !field.has(path)))
    const base = description === undefined ? input.before : description
    if (removed.size > 0 && base !== null) {
      const unlinked = unlinkTags(base, removed)
      if (unlinked !== base) description = unlinked
    }
    const written = extractTags(description === undefined ? input.before : description)
    return { tags: [...new Set([...field, ...written])], description }
  }
  if (description === undefined) return { tags: [...current], description }
  const was = new Set(extractTags(input.before))
  const now = extractTags(description)
  const dropped = new Set([...was].filter((path) => !now.includes(path)))
  return {
    tags: [...new Set([...[...current].filter((path) => !dropped.has(path)), ...now])],
    description,
  }
}

/**
 * The tags pane: every tag (and every level above a nested one) carried by a doc or task the
 * caller can see, with how many visible docs and tasks carry it or a tag nested under it.
 */
export const tagTree = Effect.gen(function* () {
  const store = yield* TagStore
  const rows = yield* store.countTags(yield* CurrentActor)
  return rows.map((row): TagCount => ({ path: row.path, docs: row.docs, tasks: row.tasks }))
}).pipe(Effect.withSpan("tags.tree"))

/** Every visible doc and task carrying the tag or a tag nested under it. */
export const taggedItems = (query: TagItemsQuery) =>
  Effect.gen(function* () {
    const store = yield* TagStore
    const rows = yield* store.listTagged(yield* CurrentActor, query.path)
    const items = new Map<string, TaggedItem>()
    for (const row of rows) {
      const item = items.get(row.id)
      if (item !== undefined) {
        if (!item.tags.includes(row.path))
          items.set(row.id, { ...item, tags: [...item.tags, row.path] })
        continue
      }
      items.set(row.id, {
        id: row.id,
        type: row.type,
        title: row.title,
        projectId: row.projectId as ProjectId | null,
        projectKey: row.projectKey,
        number: row.number,
        tags: [row.path],
        updatedAt: row.updatedAt,
      })
    }
    return [...items.values()].map((item) => ({ ...item, tags: [...item.tags].sort() }))
  }).pipe(Effect.withSpan("tags.items"))

const SUGGEST_LIMIT = 20

/** Tag autocomplete: tags carried by something the caller can see, matching what was typed. */
export const suggestTags = (query: TagSuggestQuery) =>
  Effect.gen(function* () {
    const store = yield* TagStore
    const typed = (query.q ?? "").trim().replace(/^#/, "").toLowerCase()
    return yield* store.suggestTags(yield* CurrentActor, typed, SUGGEST_LIMIT)
  }).pipe(Effect.withSpan("tags.suggest"))
