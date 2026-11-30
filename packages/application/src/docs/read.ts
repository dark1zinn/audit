/**
 * Shared doc reads for commands and queries: one live doc, the public node shape and sibling
 * ordering.
 */
import type { DocNode } from "@audit/domain/docs/schema"
import { NotFound } from "@audit/domain/errors"
import type { DocId, EntityId } from "@audit/domain/ids"
import { keyBetween } from "@audit/domain/ordering"
import { Effect } from "effect"
import { type DocRow, DocsReads } from "./ports.ts"

/** Loads one live doc or fails with NotFound. */
export const loadDoc = (docId: DocId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const row = yield* reads.findDoc(docId)
    if (row === undefined) return yield* new NotFound({ entity: "doc", id: docId })
    return row
  })

/** The public node shape of a doc row. */
export const toNode = (row: DocRow): DocNode => ({
  id: row.id,
  parentId: row.parentId,
  projectId: row.projectId,
  title: row.title,
  icon: row.icon,
  position: row.position,
  restricted: row.restricted,
  reviewEveryDays: row.reviewEveryDays,
  ownerUserId: row.ownerUserId,
  verifiedAt: row.verifiedAt,
  lastEditedAt: row.lastEditedAt,
  updatedAt: row.updatedAt,
  version: row.version,
  createdBy: row.createdBy,
  dailyDate: row.dailyDate,
  personal: row.personalOwnerId !== null,
  properties: row.properties,
  aliases: row.aliases,
})

/**
 * Fractional position for a doc placed after `afterId` under `parentId`. `afterId` omitted puts it
 * last, `null` first.
 */
export const positionAmong = (parentId: EntityId, afterId: DocId | null | undefined) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const siblings = yield* reads.listDocsUnder(parentId)
    const positions = siblings.map((s) => s.position)
    if (afterId === undefined) return keyBetween(positions.at(-1) ?? null, null)
    if (afterId === null) return keyBetween(null, positions[0] ?? null)
    const index = siblings.findIndex((s) => s.id === afterId)
    if (index === -1) return keyBetween(positions.at(-1) ?? null, null)
    return keyBetween(siblings[index]!.position, siblings[index + 1]?.position ?? null)
  })
