/**
 * Links stored in doc content: the `references` and `doc_anchors` derived from it, the check that
 * every target id carried into a doc is one its writer may see, and title resolution on import.
 */
import { CurrentActor } from "@audit/domain/actor"
import type { DocAnchor } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { extractAnchors, extractLinks, mapLinks } from "@audit/editor/links"
import { extractMentions, unlinkMentions } from "@audit/editor/mentions"
import { Effect } from "effect"
import { ReferenceStore, syncReferences } from "../references.ts"
import { syncDocTags } from "../tags/tags.ts"
import { DocsReads, DocsStore, type DocRow } from "./ports.ts"

/** Makes the doc's `doc_anchors` exactly the anchors in its content. */
const syncAnchors = (docId: DocId, anchors: ReadonlyArray<DocAnchor>) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const store = yield* DocsStore
    const current = new Map((yield* reads.listAnchors(docId)).map((row) => [row.anchorId, row]))
    const wanted = new Set(anchors.map((anchor) => anchor.anchorId))
    yield* store.deleteAnchors(
      docId,
      [...current.keys()].filter((anchorId) => !wanted.has(anchorId)),
    )
    yield* store.upsertAnchors(
      docId,
      anchors.filter((anchor) => {
        const row = current.get(anchor.anchorId)
        return (
          row === undefined ||
          row.kind !== anchor.kind ||
          row.text !== anchor.text ||
          row.position !== anchor.position
        )
      }),
    )
  })

/**
 * Makes the doc's mention, wikilink and embed references, its anchors and its tags exactly what
 * `json` holds. Runs in the transaction that stores the content.
 */
export const syncDocLinks = (docId: DocId, json: JsonNode) =>
  Effect.gen(function* () {
    yield* syncReferences(
      docId,
      "mention",
      extractMentions(json).map((mention) => ({
        targetId: mention.id as EntityId,
        snippet: mention.snippet,
      })),
    )
    // Links into the doc itself (same-note `[[#…]]`) name no other entity: no reference row.
    const links = extractLinks(json).filter((link) => link.targetId !== docId)
    for (const kind of ["wikilink", "embed"] as const) {
      yield* syncReferences(
        docId,
        kind,
        links
          .filter((link) => link.kind === kind)
          .map((link) => ({
            targetId: link.targetId as EntityId | null,
            anchor: link.anchor,
            title: link.title,
            snippet: link.snippet,
          })),
      )
    }
    yield* syncAnchors(docId, extractAnchors(json))
    yield* syncDocTags(docId, json)
  })

/**
 * Same-note links (`[[#Heading]]`, `[[#^id]]`: no target and no title) become links to `docId`,
 * the doc they sit in; an anchor naming one of its headings by text becomes that heading's id.
 * Returns `json` itself when there are none.
 */
export const resolveSameNoteLinks = (docId: DocId, json: JsonNode): JsonNode => {
  const anchors = extractAnchors(json)
  return mapLinks(json, (target) =>
    target.targetType === "doc" &&
    target.targetId === null &&
    target.title.length === 0 &&
    target.anchor !== null
      ? { ...target, targetId: docId, anchor: headingAnchor(target.anchor, anchors) }
      : target,
  )
}

/**
 * Content with every target id the actor may not see treated as missing: a wikilink or embed to
 * it becomes an unresolved link to the title it shows, and a mention of it becomes its text.
 * Target ids arriving in a doc (pasted, imported, edited by the assistant) are untrusted: only
 * the ids the doc already references (`docId`, checked when they were added) and the ids the
 * actor can see are kept, so a hidden id answers exactly like a missing one. Returns `json`
 * itself when nothing changed.
 */
export const vetLinkTargets = (docId: DocId | null, json: JsonNode) =>
  Effect.gen(function* () {
    const store = yield* ReferenceStore
    const actor = yield* CurrentActor
    const known = new Set<string>(docId === null ? [] : [docId])
    if (docId !== null) {
      for (const kind of ["mention", "wikilink", "embed"] as const) {
        for (const row of yield* store.listTargets(docId, kind)) {
          if (row.targetId !== null) known.add(row.targetId)
        }
      }
    }
    const carried = new Set<string>()
    for (const link of extractLinks(json)) {
      if (link.targetId !== null && !known.has(link.targetId)) carried.add(link.targetId)
    }
    for (const mention of extractMentions(json)) {
      if (!known.has(mention.id)) carried.add(mention.id)
    }
    if (carried.size === 0) return json
    const visible = new Set<string>(yield* store.filterVisible(actor, [...carried] as EntityId[]))
    const kept = (id: string) => known.has(id) || visible.has(id)
    const links = mapLinks(json, (target) =>
      target.targetId === null || kept(target.targetId) ? target : { ...target, targetId: null },
    )
    return unlinkMentions(links, (mention) => kept(mention.id))
  })

/** How close a candidate doc sits to the doc a link is in: same parent, same project, anywhere. */
export const closeness = (candidate: DocRow, placement: Placement) => {
  if (candidate.parentId === placement.parentId) return 0
  if (candidate.projectId === placement.projectId) return 1
  return 2
}

export interface Placement {
  readonly parentId: EntityId
  readonly projectId: string | null
}

/**
 * The doc among `candidates` titled `title` (or with it as an alias, ignoring case) closest to
 * `placement`; `undefined` when none is, or several are equally close.
 */
export const closestTitled = (
  candidates: ReadonlyArray<DocRow>,
  title: string,
  placement: Placement,
): DocRow | undefined => {
  const lower = title.toLowerCase()
  const named = candidates.filter(
    (doc) =>
      doc.title.toLowerCase() === lower ||
      doc.aliases.some((alias) => alias.toLowerCase() === lower),
  )
  const best = Math.min(...named.map((doc) => closeness(doc, placement)))
  const closest = named.filter((doc) => closeness(doc, placement) === best)
  return closest.length === 1 ? closest[0] : undefined
}

/** The visible doc a link titled `title` resolves to from `placement` (`closestTitled`). */
export const visibleDocTitled = (title: string, placement: Placement) =>
  Effect.gen(function* () {
    if (title.length === 0) return undefined
    const reads = yield* DocsReads
    const candidates = yield* reads.listVisibleDocsTitled(yield* CurrentActor, [
      title.toLowerCase(),
    ])
    return closestTitled(candidates, title, placement)
  })

/**
 * Resolves unresolved doc links in `json` by title or alias, among the docs the actor can see
 * (the link then carries the doc's real title): a doc in the same folder wins, then one in the
 * same project, then any. Several equally close docs leave the link unresolved. A resolved link's anchor that names a heading by its text becomes that
 * heading's id. Returns `json` itself when nothing resolved.
 */
export const resolveLinkTitles = (json: JsonNode, placement: Placement) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const actor = yield* CurrentActor
    const titles = [
      ...new Set(
        extractLinks(json)
          .filter((link) => link.targetId === null && link.targetType === "doc")
          .map((link) => link.title.toLowerCase())
          .filter((title) => title.length > 0),
      ),
    ]
    if (titles.length === 0) return json
    const candidates = yield* reads.listVisibleDocsTitled(actor, titles)
    const chosen = new Map<string, DocRow>()
    for (const title of titles) {
      const closest = closestTitled(candidates, title, placement)
      if (closest !== undefined) chosen.set(title, closest)
    }
    const anchors = new Map<string, ReadonlyArray<DocAnchor>>()
    for (const doc of new Set(chosen.values())) {
      anchors.set(doc.id, yield* reads.listAnchors(doc.id))
    }
    return mapLinks(json, (target) => {
      if (target.targetId !== null || target.targetType !== "doc") return target
      const doc = chosen.get(target.title.toLowerCase())
      if (doc === undefined) return target
      return {
        ...target,
        targetId: doc.id,
        title: doc.title,
        anchor: headingAnchor(target.anchor, anchors.get(doc.id) ?? []),
      }
    })
  })

/** An anchor naming a heading by its text becomes the heading's id; others stay as they are. */
export const headingAnchor = (anchor: string | null, anchors: ReadonlyArray<DocAnchor>) => {
  if (anchor === null || anchor.startsWith("^")) return anchor
  if (anchors.some((row) => row.anchorId === anchor)) return anchor
  const text = anchor.toLowerCase()
  const heading = anchors.find((row) => row.kind === "heading" && row.text.toLowerCase() === text)
  return heading?.anchorId ?? anchor
}
