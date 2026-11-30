/**
 * Create-on-click for unresolved links: `[[Not yet written]]` gets a doc (an existing one the
 * actor can see, or a new one beside the doc the link is in), and every unresolved link with that
 * title in the docs the actor may edit points at it.
 */
import { CurrentActor } from "@audit/domain/actor"
import { DocTitle, ResolvedDocLink, type DocAnchor } from "@audit/domain/docs/schema"
import { DocId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { isJsonNode } from "@audit/editor/json"
import { mapLinks, type LinkTarget } from "@audit/editor/links"
import { updateLinks, updateLinksInState } from "@audit/editor/ydoc"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { ReferenceStore } from "../references.ts"
import { emit, record } from "../trail.ts"
import { insertNewDoc } from "./commands.ts"
import { closeness, headingAnchor, syncDocLinks } from "./links.ts"
import { LiveDocuments } from "./live-documents.ts"
import { DocsReads, DocsStore, type DocRow } from "./ports.ts"
import { loadDoc } from "./read.ts"

/** Points every unresolved doc link titled `title` (any case) at `doc`, heading text → heading id. */
const resolveTo =
  (
    title: string,
    doc: { readonly id: DocId; readonly title: string },
    anchors: ReadonlyArray<DocAnchor>,
  ) =>
  (target: LinkTarget): LinkTarget =>
    target.targetId === null &&
    target.targetType === "doc" &&
    target.title.toLowerCase() === title.toLowerCase()
      ? {
          ...target,
          targetId: doc.id,
          title: doc.title,
          anchor: headingAnchor(target.anchor, anchors),
        }
      : target

/** The doc an unresolved `[[title]]` in `source` names (by title or alias): the closest one the actor can see. */
const findTitled = (source: DocRow, title: string) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const named = yield* reads.listVisibleDocsTitled(yield* CurrentActor, [title])
    const placement = { parentId: source.parentId, projectId: source.projectId }
    let best: DocRow | undefined
    for (const doc of named) {
      if (best === undefined || closeness(doc, placement) < closeness(best, placement)) best = doc
    }
    return best
  })

/**
 * Rewrites the stored links of `docId` with `change`, with its references, a `doc.links_resolved`
 * trail entry and an `edited` event. False when the doc held no such link.
 */
const rewriteStored = (docId: DocId, change: (target: LinkTarget) => LinkTarget, title: string) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const store = yield* DocsStore
    const state = yield* reads.findDocState(docId)
    if (state.ydoc === null || !isJsonNode(state.content)) return false
    const ydoc = updateLinksInState(state.ydoc, change)
    if (ydoc === null) return false
    const json: JsonNode = mapLinks(state.content, change)
    yield* store.updateDoc(docId, { ydoc, content: json as Record<string, unknown> })
    yield* syncDocLinks(docId, json)
    const doc = yield* loadDoc(docId)
    yield* record({
      action: "doc.links_resolved",
      entityId: docId,
      entityType: "doc",
      projectId: doc.projectId,
      details: { title },
    })
    yield* emit({
      _tag: "DocChanged",
      kind: "edited",
      docId,
      entityId: docId,
      projectId: doc.projectId,
      actorId: yield* currentUser("doc.links_resolved"),
      version: doc.version,
    })
    return true
  })

const resolveDocLinkCommand = Command.make("doc.link.resolve", {
  input: Schema.Struct({ docId: DocId, title: DocTitle }),
  output: Schema.Struct({
    ...ResolvedDocLink.fields,
    /** The docs whose links the actor may rewrite; their live sessions take the change too. */
    sources: Schema.Array(DocId),
  }),
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("doc.update", input.docId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      const reads = yield* DocsReads
      const references = yield* ReferenceStore
      const actor = yield* CurrentActor
      const source = yield* loadDoc(input.docId)
      const existing = yield* findTitled(source, input.title)
      let target: { readonly id: DocId; readonly title: string }
      if (existing === undefined) {
        yield* authz.requireOn("doc.create", source.parentId)
        const created = yield* insertNewDoc({ parentId: source.parentId, title: input.title })
        target = { id: created.id, title: created.title }
      } else {
        target = { id: existing.id, title: existing.title }
      }
      const change = resolveTo(input.title, target, yield* reads.listAnchors(target.id))
      // Docs the actor cannot see are never listed; those they may read but not edit are skipped.
      const candidates = new Set<DocId>([
        input.docId,
        ...((yield* references.listUnresolvedSources(actor, input.title)) as DocId[]),
      ])
      const sources: DocId[] = []
      for (const docId of candidates) {
        if (!(yield* authz.can("doc.update", docId))) continue
        if ((yield* reads.findDocProjectStatus(docId)) === "archived") continue
        sources.push(docId)
        yield* rewriteStored(docId, change, input.title)
      }
      return { docId: target.id, title: target.title, created: existing === undefined, sources }
    }),
})

/**
 * Resolves the unresolved links titled `title`, starting from the doc `docId` the link was clicked
 * in (`doc.update` on it): an existing doc with that title the actor can see (nearest folder, then
 * project, then anywhere) or a new doc beside `docId`. Stored content changes in the command's
 * transaction; once it has committed, the docs open in the collaboration server take the same
 * attribute edits live, so nothing their editors typed meanwhile is lost.
 */
export const resolveDocLink = (input: { readonly docId: DocId; readonly title: string }) =>
  Effect.gen(function* () {
    const result = yield* resolveDocLinkCommand.execute(input)
    const actor = yield* CurrentActor
    const live = yield* LiveDocuments
    const reads = yield* DocsReads
    const open = result.sources.filter((docId) => live.isOpen(docId))
    if (actor._tag === "user" && open.length > 0) {
      const change = resolveTo(
        input.title,
        { id: result.docId, title: result.title },
        yield* reads.listAnchors(result.docId),
      )
      for (const docId of open) {
        yield* live.updateLinks(docId, (ydoc) => void updateLinks(ydoc, change), actor)
      }
    }
    return { docId: result.docId, title: result.title, created: result.created }
  })
