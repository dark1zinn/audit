/**
 * Doc content: Yjs state load/save, version restore, Markdown/HTML export and import.
 *
 * The signatures are the contract the commands and HTTP handlers call. Saves go through
 * `saveDocContent`, a Command, so the collab server writes the same way every other feature does.
 */
import type { DocChanged } from "@audit/domain/events"
import type { ExportFormat, ImportMarkdownInput } from "@audit/domain/docs/schema"
import type { DocId, DocVersionId, EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { NotFound } from "@audit/domain/errors"
import { jsonToHtml } from "@audit/editor/html"
import { isJsonNode, type JsonNode } from "@audit/editor/json"
import { jsonToMarkdown, markdownToJson } from "@audit/editor/markdown"
import { extractMentions } from "@audit/editor/mentions"
import { jsonToText } from "@audit/editor/text"
import { EMPTY_DOC, jsonToState, stateToJson } from "@audit/editor/ydoc"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import { cleanRichDoc, droppedContent } from "../rich-text.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { createEntity, touchEntity } from "../entities.ts"
import { syncReferences } from "../references.ts"
import { CommandScope, emit, record } from "../trail.ts"
import { assertWritable } from "../projects/read.ts"
import { loadDoc, positionAmong } from "./read.ts"
import { type DocState, DocsReads, DocsStore } from "./ports.ts"
import { snapshotDoc } from "./versions.ts"

export interface ExportedDoc {
  readonly filename: string
  readonly contentType: string
  readonly body: string
}

/** Coalescing window for `doc.edited` audit entries, per user and doc. */
const AUDIT_WINDOW_MS = 10 * 60_000
/** A save whose text moved this many characters since the last audit entry is always recorded. */
const AUDIT_CHARS = 1000

/** Loads the doc's Yjs state and JSON content. */
export const loadDocState = (docId: DocId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    return yield* reads.findDocState(docId)
  })

const SaveDocContentInput = Schema.Struct({
  docId: Schema.String,
  ydocState: Schema.Uint8Array,
})

/** The `chars` recorded in a `doc.edited` entry's details, 0 when absent. */
const auditChars = (meta: unknown): number => {
  if (typeof meta !== "object" || meta === null || !("details" in meta)) return 0
  const details = meta.details
  if (typeof details !== "object" || details === null || !("chars" in details)) return 0
  return typeof details.chars === "number" ? details.chars : 0
}

/** The last `doc.edited` entry by this user on this doc, or null when there is none. */
const lastAudit = (docId: DocId, userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const last = yield* store.findLastEditAudit(docId, userId)
    if (last === undefined) return null
    return { at: last.at, chars: auditChars(last.meta) }
  })

/**
 * Persists the Yjs state after an edit, with its derived JSON and text, and the mention references.
 * Runs as a command: the actor is the editing user. The `doc.edited` audit entry is coalesced: one
 * per user and doc per 10 minutes, unless the text moved by `AUDIT_CHARS` since that entry.
 */
export const saveDocContent = Command.make("doc.content.save", {
  input: SaveDocContentInput,
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("doc.update", input.docId as DocId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const docId = input.docId as DocId
      const userId = yield* currentUser("doc.content.save")
      const store = yield* DocsStore
      const doc = yield* loadDoc(docId)
      if (doc.projectId !== null) yield* assertWritable(doc.projectId)
      const raw = stateToJson(input.ydocState)
      const json = yield* cleanRichDoc(raw, "content", "doc")
      // Dropped content (an external image, an unsafe link) must not survive in the stored state;
      // the "repaired" event then pushes the clean state into live sessions.
      const repaired = droppedContent(raw, json)
      const text = jsonToText(json)
      const now = new Date()
      yield* store.updateDoc(docId, {
        ydoc: repaired ? jsonToState(json) : input.ydocState,
        content: json as Record<string, unknown>,
        contentText: text,
        lastEditedBy: userId,
        lastEditedAt: now,
      })
      yield* store.updateSearchText(docId, text, now)
      yield* syncReferences(
        docId,
        "mention",
        extractMentions(json).map((mention) => ({
          targetId: mention.id as EntityId,
          snippet: mention.snippet,
        })),
      )
      // The command's automatic trail entry is replaced by the coalesced `doc.edited` below.
      const scope = yield* CommandScope
      scope.trailEntries++
      const last = yield* lastAudit(docId, userId)
      const chars = text.length
      const due =
        last === null ||
        now.getTime() - last.at.getTime() >= AUDIT_WINDOW_MS ||
        Math.abs(chars - last.chars) >= AUDIT_CHARS
      if (due) {
        yield* record({
          action: "doc.edited",
          entityId: docId,
          entityType: "doc",
          projectId: doc.projectId,
          details: { chars },
        })
      } else {
        scope.trailEntries--
      }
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
    yield* replaceDocState(row.docId, { ydoc: row.snapshot, content: row.content }, restoredBy, {
      action: "doc.version_restored",
      details: { version: row.version },
      versionKind: "restore",
    })
  })

/**
 * The one path that replaces a doc's content: stores the Yjs state and its JSON, snapshots the
 * result, records the trail entry, and emits one `restored` DocChanged so live sessions reload.
 * Version restore and approved AI edits both write through here.
 */
export const replaceDocState = (
  docId: DocId,
  state: DocState,
  editedBy: UserId,
  change: {
    readonly action: string
    readonly details: Record<string, unknown>
    readonly versionKind: "auto" | "restore"
  },
) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const doc = yield* loadDoc(docId)
    const json = isJsonNode(state.content)
      ? yield* cleanRichDoc(state.content, "content", "doc")
      : EMPTY_DOC
    const text = jsonToText(json)
    yield* store.updateDoc(docId, {
      ydoc: droppedContent(state.content, json) ? jsonToState(json) : state.ydoc,
      content: json as Record<string, unknown>,
      contentText: text,
      lastEditedBy: editedBy,
      lastEditedAt: new Date(),
    })
    const version = yield* touchEntity(docId, { searchText: text })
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

/** Renders the doc as Markdown or HTML. */
export const exportDoc = (docId: DocId, format: ExportFormat) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const row = yield* reads.findDocContent(docId)
    if (row === undefined) return yield* new NotFound({ entity: "doc", id: docId })
    const json: JsonNode = isJsonNode(row.content) ? row.content : EMPTY_DOC
    const slug = slugOf(row.title)
    if (format === "md") {
      return {
        filename: `${slug}.md`,
        contentType: "text/markdown; charset=utf-8",
        body: jsonToMarkdown(json),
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

/** Creates a doc under `parentId` from Markdown. Returns the new doc id. */
export const importMarkdown = (input: ImportMarkdownInput, createdBy: UserId) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const json = yield* cleanRichDoc(markdownToJson(input.markdown), "markdown", "doc")
    const firstHeading = json.content?.find((node) => node.type === "heading")
    const headingText = jsonToText({ type: "doc", content: firstHeading ? [firstHeading] : [] })
    const title = input.title ?? (headingText.length > 0 ? headingText : "Untitled")
    const text = jsonToText(json)
    const placement = yield* placementUnder(input.parentId as EntityId)
    const id = yield* createEntity<DocId>({
      type: "doc",
      title,
      searchText: text,
      parentId: input.parentId as EntityId,
      projectId: placement.projectId,
    })
    yield* store.insertDoc({
      id,
      parentDocId: placement.parentDocId,
      projectId: placement.projectId,
      position: yield* positionAmong(input.parentId as EntityId, undefined),
      ydoc: jsonToState(json),
      content: json as Record<string, unknown>,
      contentText: text,
      lastEditedBy: createdBy,
      lastEditedAt: new Date(),
    })
    return id
  })
