/**
 * Postgres adapters for uploaded files: the `files` rows, their entities and storage usage.
 */
import { FileReads, FileStore } from "@audit/application/files/ports"
import { entities, files, workspace } from "@audit/db/schema"
import type { FileId, ProjectId } from "@audit/domain/ids"
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"

export const FileStoreLive = Layer.effect(
  FileStore,
  Effect.gen(function* () {
    const db = yield* Db
    return FileStore.of({
      findParent: (id) =>
        db
          .select({
            type: entities.type,
            projectId: entities.projectId,
            deletedAt: entities.deletedAt,
          })
          .from(entities)
          .where(eq(entities.id, id))
          .pipe(
            Effect.map((rows) => {
              const row = rows[0]
              return row === undefined
                ? undefined
                : { ...row, projectId: row.projectId as ProjectId | null }
            }),
            Effect.orDie,
          ),
      insertFile: (file) =>
        db
          .insert(files)
          .values({
            id: file.id,
            storageKey: file.storageKey,
            thumbnailKey: file.thumbnailKey,
            name: file.name,
            mime: file.mime,
            size: file.size,
            sha256: file.sha256,
            uploadedBy: file.uploadedBy,
            scanStatus: file.scanStatus,
          })
          .pipe(Effect.asVoid, Effect.orDie),
      findPurgeable: (id) =>
        db
          .select({
            name: files.name,
            storageKey: files.storageKey,
            thumbnailKey: files.thumbnailKey,
            projectId: entities.projectId,
          })
          .from(files)
          .innerJoin(entities, eq(entities.id, files.id))
          .where(eq(files.id, id))
          .pipe(
            Effect.map((rows) => {
              const row = rows[0]
              return row === undefined
                ? undefined
                : { ...row, projectId: row.projectId as ProjectId | null }
            }),
            Effect.orDie,
          ),
      deleteFile: (id) =>
        db.delete(files).where(eq(files.id, id)).pipe(Effect.asVoid, Effect.orDie),
      markOrphaned: (at) =>
        Effect.gen(function* () {
          const parent = alias(entities, "parent")
          const orphanIds = db
            .select({ id: files.id })
            .from(files)
            .innerJoin(entities, eq(entities.id, files.id))
            .leftJoin(parent, eq(parent.id, entities.parentId))
            .where(
              and(
                isNull(files.unreferencedAt),
                or(isNotNull(entities.deletedAt), isNotNull(parent.deletedAt)),
              ),
            )
          const marked = yield* db
            .update(files)
            .set({ unreferencedAt: at })
            .where(inArray(files.id, orphanIds))
            .returning({ id: files.id })
          return marked.length
        }).pipe(Effect.orDie),
      listUnreferencedBefore: (cutoff) =>
        db
          .select({ id: files.id })
          .from(files)
          .where(and(isNotNull(files.unreferencedAt), lt(files.unreferencedAt, cutoff)))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as FileId)),
            Effect.orDie,
          ),
    })
  }),
)

export const FileReadsLive = Layer.effect(
  FileReads,
  Effect.gen(function* () {
    const db = yield* Db
    return FileReads.of({
      findWorkspaceSettings: () =>
        db
          .select({ settings: workspace.settings })
          .from(workspace)
          .pipe(
            Effect.map((rows): unknown => rows[0]?.settings),
            Effect.orDie,
          ),
      sumStoredBytes: () =>
        db
          .select({ used: sql<number>`coalesce(sum(${files.size}), 0)` })
          .from(files)
          .pipe(
            Effect.map((rows) => Number(rows[0]?.used ?? 0)),
            Effect.orDie,
          ),
      findDownload: (id) =>
        db
          .select({
            name: files.name,
            mime: files.mime,
            storageKey: files.storageKey,
            thumbnailKey: files.thumbnailKey,
          })
          .from(files)
          .innerJoin(entities, eq(entities.id, files.id))
          .where(and(eq(files.id, id), isNull(entities.deletedAt), isNull(files.unreferencedAt)))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
    })
  }),
)
