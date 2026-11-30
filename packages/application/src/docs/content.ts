/**
 * Doc content: Yjs state load/save, version restore, Markdown/HTML export and import.
 *
 * The signatures are the contract the commands and HTTP handlers call. Saves go through
 * `saveDocContent`, a Command, so the collab server writes the same way every other feature does.
 */
import type { DocChanged } from "@audit/domain/events"
import {
  DOC_TITLE_MAX_LENGTH,
  type ExportFormat,
  type ImportMarkdownInput,
  type MarkdownMode,
} from "@audit/domain/docs/schema"
import type { DocId, DocVersionId, EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { NotFound, ValidationError } from "@audit/domain/errors"
import { parseFrontMatter, writeFrontMatter } from "@audit/editor/frontmatter"
import { jsonToHtml } from "@audit/editor/html"
import { isJsonNode, type JsonNode } from "@audit/editor/json"
import { extractLinks } from "@audit/editor/links"
import { jsonToMarkdown, type LinkTarget } from "@audit/editor/markdown"
import { jsonToText } from "@audit/editor/text"
import { EMPTY_DOC, jsonToState, readState, replaceContent } from "@audit/editor/ydoc"
import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import { cleanRichDoc, droppedContent } from "../rich-text.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { createEntity, touchEntity } from "../entities.ts"
import { resolveEntities } from "../references.ts"
import {
  type Placement,
  resolveLinkTitles,
  resolveSameNoteLinks,
  syncDocLinks,
  vetLinkTargets,
  visibleDocTitled,
} from "./links.ts"
import { exportFrontMatter, importFrontMatter } from "./front-matter.ts"
import { emit, record } from "../trail.ts"
import { assertWritable } from "../projects/read.ts"
import { loadDoc, positionAmong } from "./read.ts"
import { DocsReads, DocsStore } from "./ports.ts"
import { snapshotDoc } from "./versions.ts"

export interface ExportedDoc {
  readonly filename: string
  readonly contentType: string
  readonly body: string
}

/** A SHA-256 of a doc's stored JSON content; equal fingerprints mean unchanged content. */
export const contentFingerprint = (content: unknown): string =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex")

/** Loads a live doc's Yjs state and JSON content. `NotFound` when it is missing or soft-deleted. */
export const loadDocState = (docId: DocId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    if ((yield* reads.findDoc(docId)) === undefined) {
      return yield* new NotFound({ entity: "doc", id: docId })
    }
    return yield* reads.findDocState(docId)
  })

const SaveDocContentInput = Schema.Struct({
  docId: Schema.String,
  ydocState: Schema.Uint8Array,
})

/**
 * Largest Yjs state a doc may store: room for edit history on top of the 1 MiB of JSON a doc may
 * hold. Larger states would also be too large to read back.
 */
export const MAX_DOC_STATE_BYTES = 8 * 1024 * 1024

const invalidState = (message: string) => new ValidationError({ message, field: "ydocState" })

/**
 * The editor JSON of a Yjs state a client sent. Refuses oversized and malformed states, and states
 * holding root types besides the editor's fragment: nothing reads or cleans those, so they would
 * be stored as sent.
 */
const readClientState = (state: Uint8Array) =>
  Effect.gen(function* () {
    if (state.byteLength > MAX_DOC_STATE_BYTES) return yield* invalidState("document is too large")
    const decoded = yield* Effect.try({
      try: () => readState(state),
      catch: () => invalidState("document state is invalid"),
    })
    if (decoded.otherRoots.length > 0) {
      return yield* invalidState("document state holds data outside the document")
    }
    return decoded.json
  })

/**
 * Content as stored: sanitized, with every target id the actor may not see treated as missing and
 * same-note links (`[[#Heading]]`, from pasted or AI-written Markdown) pointing at the doc itself.
 */
const storedContent = (docId: DocId, raw: unknown) =>
  Effect.gen(function* () {
    const cleaned = yield* cleanRichDoc(raw, "content", "doc")
    return { cleaned, json: resolveSameNoteLinks(docId, yield* vetLinkTargets(docId, cleaned)) }
  })

/**
 * Persists the Yjs state after an edit, with its derived JSON and text, its references (mentions,
 * wikilinks, embeds) and anchors. Runs as a command: the actor is the editing user. Every save
 * records `doc.edited` on the doc with the text length and a SHA-256 of the stored content, so the
 * trail shows each version saved.
 */
export const saveDocContent = Command.make("doc.content.save", {
  input: SaveDocContentInput,
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("doc.update", input.docId as DocId)
    }),
  prepare: (input) => readClientState(input.ydocState),
  run: (input, raw) =>
    Effect.gen(function* () {
      const docId = input.docId as DocId
      const userId = yield* currentUser("doc.content.save")
      const store = yield* DocsStore
      const doc = yield* loadDoc(docId)
      if (doc.projectId !== null) yield* assertWritable(doc.projectId)
      const { cleaned, json } = yield* storedContent(docId, raw)
      // Dropped content (an external image, an unsafe link, a link to an id the editor may not
      // see) must not survive in the stored state; the "repaired" event then pushes the clean
      // state into live sessions.
      const repaired = droppedContent(raw, cleaned) || json !== cleaned
      const text = jsonToText(json)
      const now = new Date()
      yield* store.updateDoc(docId, {
        ydoc: repaired ? replaceContent(input.ydocState, json) : input.ydocState,
        content: json as Record<string, unknown>,
        contentText: text,
        lastEditedBy: userId,
        lastEditedAt: now,
      })
      yield* store.updateSearchText(docId, text, now)
      yield* syncDocLinks(docId, json)
      yield* record({
        action: "doc.edited",
        entityId: docId,
        entityType: "doc",
        projectId: doc.projectId,
        details: {
          chars: text.length,
          sha256: createHash("sha256").update(JSON.stringify(json)).digest("hex"),
        },
      })
      yield* emit({
        _tag: "DocChanged",
        kind: repaired ? "repaired" : "edited",
        docId,
        entityId: docId,
        projectId: doc.projectId,
        actorId: userId,
        version: doc.version,
      } satisfies typeof DocChanged.Type)
    }),
})

/**
 * Replaces the doc's content with a version's snapshot, records a `restore` version, writes a
 * `doc.version_restored` audit entry and emits one `restored` DocChanged after the commit.
 */
export const restoreVersion = (versionId: DocVersionId, restoredBy: UserId) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const row = yield* store.findVersionSnapshot(versionId)
    if (row === undefined) return yield* new NotFound({ entity: "doc_version", id: versionId })
    yield* replaceDocState(row.docId, row.content, restoredBy, {
      action: "doc.version_restored",
      details: { version: row.version },
      versionKind: "restore",
    })
  })

/**
 * The one path that replaces a doc's content: stores `content` as a change on top of the doc's
 * Yjs history (`replaceContent`), snapshots the result, records the trail entry, and emits one
 * `restored` DocChanged so live sessions take the new content. Keeping the history means a client
 * that reconnects with an older copy merges the replacement rather than duplicating its text.
 * Version restore and approved AI edits all write through here.
 */
export const replaceDocState = (
  docId: DocId,
  content: unknown,
  editedBy: UserId,
  change: {
    readonly action: string
    readonly details: Record<string, unknown>
    readonly versionKind: "auto" | "restore"
  },
) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const reads = yield* DocsReads
    const doc = yield* loadDoc(docId)
    const json = isJsonNode(content) ? (yield* storedContent(docId, content)).json : EMPTY_DOC
    const text = jsonToText(json)
    const current = yield* reads.findDocState(docId)
    yield* store.updateDoc(docId, {
      ydoc: replaceContent(current.ydoc, json),
      content: json as Record<string, unknown>,
      contentText: text,
      lastEditedBy: editedBy,
      lastEditedAt: new Date(),
    })
    const version = yield* touchEntity(docId, { searchText: text })
    yield* syncDocLinks(docId, json)
    yield* snapshotDoc(docId, change.versionKind, null, editedBy)
    yield* record({
      action: change.action,
      entityId: docId,
      entityType: "doc",
      projectId: doc.projectId,
      details: change.details,
    })
    yield* emit({
      _tag: "DocChanged",
      kind: "restored",
      docId,
      entityId: docId,
      projectId: doc.projectId,
      actorId: editedBy,
      version,
    } satisfies typeof DocChanged.Type)
  })

const slugOf = (title: string) => {
  const slug = title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
  return slug.length > 0 ? slug : "doc"
}

/**
 * Portable export's link text: the current title (a task's key) and heading text of each target
 * the exporter can see. A target they cannot see, or a deleted one, keeps the title stored in the
 * doc, which its readers already have, so nothing new is revealed.
 */
export const liveLinkText = (json: JsonNode) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const links = extractLinks(json)
    const ids = [
      ...new Set(links.flatMap((link) => (link.targetId === null ? [] : [link.targetId]))),
    ] as EntityId[]
    const refs = yield* resolveEntities(ids)
    const visible = (id: string) => {
      const ref = refs[id]
      return ref !== undefined && !ref.restricted && !ref.deleted ? ref : undefined
    }
    const headings = new Map<string, ReadonlyMap<string, string>>()
    for (const link of links) {
      const id = link.targetId
      if (id === null || link.anchor === null || headings.has(id) || visible(id)?.type !== "doc") {
        continue
      }
      const anchors = yield* reads.listAnchors(id as DocId)
      headings.set(
        id,
        new Map(
          anchors.filter((row) => row.kind === "heading").map((row) => [row.anchorId, row.text]),
        ),
      )
    }
    return {
      resolveTitle: ({ targetType, targetId }: LinkTarget) => {
        const ref = targetId === null ? undefined : visible(targetId)
        return targetType === "task" ? (ref?.key ?? ref?.title) : ref?.title
      },
      resolveAnchor: ({ targetId, anchor }: LinkTarget & { readonly anchor: string }) =>
        targetId === null ? undefined : headings.get(targetId)?.get(anchor),
    }
  })

/**
 * Renders the doc as Markdown (`portable` by default, or `lossless` with every id) or HTML.
 * Portable links show their targets' current titles where the exporter may see them. Markdown writes
 * the doc's aliases, `tags` property and other typed properties as front matter, as Obsidian reads
 * them (`exportFrontMatter`).
 */
export const exportDoc = (docId: DocId, format: ExportFormat, mode: MarkdownMode = "portable") =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const row = yield* reads.findDocContent(docId)
    if (row === undefined) return yield* new NotFound({ entity: "doc", id: docId })
    const json: JsonNode = isJsonNode(row.content) ? row.content : EMPTY_DOC
    const slug = slugOf(row.title)
    if (format === "md") {
      const live = mode === "portable" ? yield* liveLinkText(json) : {}
      return {
        filename: `${slug}.md`,
        contentType: "text/markdown; charset=utf-8",
        body: writeFrontMatter(
          yield* exportFrontMatter(row, mode),
          jsonToMarkdown(json, { mode, docId, ...live }),
        ),
      } satisfies ExportedDoc
    }
    const title = row.title.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    const body = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${jsonToHtml(json)}</body></html>\n`
    return {
      filename: `${slug}.html`,
      contentType: "text/html; charset=utf-8",
      body,
    } satisfies ExportedDoc
  })

/** Where a doc created under `parentId` lives: its project (null in the space) and parent doc. */
const placementUnder = (parentId: EntityId) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const parent = yield* store.findEntity(parentId)
    if (parent?.type === "project") {
      return { projectId: parentId as ProjectId, parentDocId: null }
    }
    if (parent?.type === "doc") {
      const parentDoc = yield* loadDoc(parentId as DocId)
      return { projectId: parentDoc.projectId, parentDocId: parentDoc.id as DocId }
    }
    return { projectId: parent?.projectId ?? null, parentDocId: null }
  })

/**
 * The title of an imported doc without one: its first heading, cut to the doc title limit (without
 * splitting a surrogate pair), or "Untitled".
 */
const headingTitle = (json: JsonNode) => {
  const firstHeading = json.content?.find((node) => node.type === "heading")
  const heading = jsonToText({ type: "doc", content: firstHeading ? [firstHeading] : [] }).trim()
  const cut = heading.slice(0, DOC_TITLE_MAX_LENGTH)
  const title = (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut).trim()
  return title.length > 0 ? title : "Untitled"
}

/**
 * A link property's target for a doc imported under `placement`: the carried id when the importer
 * may read it, else the doc titled so (`visibleDocTitled`), else `null`.
 */
export const visiblePropertyLink =
  (placement: Placement) => (link: { readonly title: string; readonly id: string | null }) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      if (link.id !== null && (yield* authz.can("entity.read", link.id as EntityId))) {
        return link.id as EntityId
      }
      return ((yield* visibleDocTitled(link.title, placement))?.id ?? null) as EntityId | null
    })

/**
 * Creates a doc under `parentId` from Markdown already parsed into `json` (`markdownDoc`, before
 * the transaction), owned by its importer like a created doc. Target ids carried by the Markdown
 * are kept only when the importer may see them; unresolved doc links resolve by title among the
 * docs the importer may see, and same-note links (`[[#Heading]]`) to the new doc. Front matter
 * becomes the doc's aliases and typed properties (`importFrontMatter`; `tags` the `tags`
 * property, so the doc carries them besides its body's `#tags`). Returns the new doc id and what
 * the front matter could not carry over.
 */
export const importMarkdown = (input: ImportMarkdownInput, parsed: JsonNode, createdBy: UserId) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const title = input.title ?? headingTitle(parsed)
    const placement = yield* placementUnder(input.parentId as EntityId)
    const near = { parentId: input.parentId as EntityId, projectId: placement.projectId }
    const json = yield* resolveLinkTitles(yield* vetLinkTargets(null, parsed), near)
    const front = yield* importFrontMatter(parseFrontMatter(input.markdown).data, {
      title,
      path: "",
      resolveLink: visiblePropertyLink(near),
    })
    const text = jsonToText(json)
    const id = yield* createEntity<DocId>({
      type: "doc",
      title,
      searchText: text,
      parentId: input.parentId as EntityId,
      projectId: placement.projectId,
    })
    // Same-note links need the new doc's id; they leave the text unchanged.
    const stored = resolveSameNoteLinks(id, json)
    yield* store.insertDoc({
      id,
      parentDocId: placement.parentDocId,
      projectId: placement.projectId,
      position: yield* positionAmong(input.parentId as EntityId, undefined),
      ydoc: jsonToState(stored),
      content: stored as Record<string, unknown>,
      contentText: text,
      lastEditedBy: createdBy,
      lastEditedAt: new Date(),
      ownerUserId: createdBy,
      properties: front.properties,
      aliases: [...front.aliases],
    })
    yield* syncDocLinks(id, stored)
    return { id, issues: front.issues }
  })
