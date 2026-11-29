/**
 * Version snapshots of a doc's current state. Numbers are per doc and dense (1, 2, 3, ...).
 */
import type { DocVersion, DocVersionContent, VersionKind } from "@audit/domain/docs/schema"
import type { DocId, DocVersionId, UserId } from "@audit/domain/ids"
import { Effect } from "effect"
import { DocsReads, DocsStore, type VersionRow } from "./ports.ts"

/** Copies the doc's current Yjs state and JSON content into a new version row. Returns its number. */
export const snapshotDoc = (
  docId: DocId,
  kind: VersionKind,
  label: string | null,
  createdBy: UserId | null,
) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const store = yield* DocsStore
    const doc = yield* reads.findDocState(docId)
    return yield* store.insertVersion(
      docId,
      {
        snapshot: doc.ydoc ?? new Uint8Array(),
        content: doc.content ?? { type: "doc", content: [] },
      },
      kind,
      label,
      createdBy,
    )
  })

/** The public version shape, without its content. */
export const toVersion = (row: VersionRow): DocVersion => ({
  id: row.id as DocVersionId,
  docId: row.docId as DocId,
  version: row.version,
  label: row.label,
  kind: row.kind,
  createdBy: row.createdBy as UserId | null,
  createdAt: row.createdAt,
})

/** A version with its JSON content, for diffs. */
export const toVersionContent = (row: VersionRow): DocVersionContent => ({
  ...toVersion(row),
  content: row.content as DocVersionContent["content"],
})
