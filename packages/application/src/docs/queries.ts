/**
 * Doc reads: project and space trees, one doc with the caller's role, versions and export.
 * Single-item reads check `doc.read` on the doc; lists return only the docs the caller may see.
 */
import type { AdminDocRead, ExportFormat, MarkdownMode } from "@audit/domain/docs/schema"
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Forbidden, NotFound } from "@audit/domain/errors"
import type { DocId, DocVersionId, ProjectId } from "@audit/domain/ids"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { writeTrail } from "../trail.ts"
import { exportDoc as exportContent } from "./content.ts"
import { DocsReads } from "./ports.ts"
import { loadDoc, toNode } from "./read.ts"
import { toVersion, toVersionContent } from "./versions.ts"

/** Live docs of one project the caller may see, in tree order. */
export const projectTree = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const rows = yield* reads.listProjectDocs(yield* CurrentActor, projectId)
    return rows.map(toNode)
  })

/** Live workspace-space docs the caller may see, in tree order. */
export const spaceTree = () =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const rows = yield* reads.listSpaceDocs(yield* CurrentActor)
    return rows.map(toNode)
  })

/** One doc with the caller's role on it (null for system and AI actors). */
export const getDoc = (docId: DocId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("doc.read", docId)
    const doc = yield* loadDoc(docId)
    const userId = actorUserId(yield* CurrentActor)
    if (userId === null) {
      return yield* new Forbidden({ action: "doc.read", message: "Only users have a doc role" })
    }
    const myRole = yield* authz.roleOn(userId, docId)
    if (myRole === null) return yield* new NotFound({ entity: "doc", id: docId })
    return { ...toNode(doc), myRole }
  })

/** Version history of a doc, newest first. */
export const listVersions = (docId: DocId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("doc.read", docId)
    const reads = yield* DocsReads
    const rows = yield* reads.listVersions(docId)
    return rows.map(toVersion)
  })

/** One version of a doc, with its content for diffing. */
export const getVersion = (docId: DocId, versionId: DocVersionId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("doc.read", docId)
    const reads = yield* DocsReads
    const row = yield* reads.findVersion(docId, versionId)
    if (row === undefined) {
      return yield* new NotFound({ entity: "doc_version", id: versionId })
    }
    return toVersionContent(row)
  })

/** Exports a doc as Markdown (portable or lossless) or HTML. */
export const exportDoc = (docId: DocId, format: ExportFormat, mode?: MarkdownMode) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("doc.read", docId)
    return yield* exportContent(docId, format, mode)
  })

/**
 * Admin path to a person's private doc (a daily note): owners and admins read it as Markdown, and
 * every read is recorded as `admin.read_private`. Other docs are read through the normal path, so
 * they answer NotFound here, the same as missing ones.
 */
export const adminReadDoc = (docId: DocId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("private.read")
    const reads = yield* DocsReads
    const row = yield* reads.findDoc(docId)
    if (row === undefined || row.personalOwnerId === null) {
      return yield* new NotFound({ entity: "doc", id: docId })
    }
    yield* writeTrail({
      action: "admin.read_private",
      entityId: docId,
      entityType: "doc",
      projectId: row.projectId,
      details: { docId, ownerId: row.personalOwnerId },
    })
    const exported = yield* exportContent(docId, "md")
    return { ...toNode(row), markdown: exported.body } satisfies AdminDocRead
  })
