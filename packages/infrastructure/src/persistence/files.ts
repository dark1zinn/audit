/**
 * Postgres adapters for uploaded files: the `files` rows, their entities and storage usage.
 */
import { FileReads, FileStore } from "@audit/application/files/ports"
import { entities, files, workspace } from "@audit/db/schema"
import type { FileId, ProjectId } from "@audit/domain/ids"
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"

/** True when the file's entity, or any entity above it along `parent_id`, is soft-deleted. */
export const fileOrphaned = sql`exists (
  with recursive up(id, parent_id, deleted_at) as (
    select e.id, e.parent_id, e.deleted_at from entities e where e.id = ${files.id}
    union all
    select p.id, p.parent_id, p.deleted_at from entities p join up on p.id = up.parent_id
  ) cycle id set is_cycle using visited
  select 1 from up where up.deleted_at is not null
)`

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
      lockForPurge: (id) =>
        Effect.gen(function* () {
          const locked = yield* db
            .select({ id: files.id })
            .from(files)
            .where(eq(files.id, id))
            .for("update")
          if (locked.length === 0) return undefined
          // A separate statement, so it reads what a concurrent restore committed before the lock.
          const rows = yield* db
            .select({
              name: files.name,
              storageKey: files.storageKey,
              thumbnailKey: files.thumbnailKey,
              projectId: entities.projectId,
              unreferenced: sql<boolean>`${files.unreferencedAt} is not null`,
              orphaned: sql<boolean>`${fileOrphaned}`,
            })
            .from(files)
            .innerJoin(entities, eq(entities.id, files.id))
            .where(eq(files.id, id))
          const row = rows[0]
          return row === undefined
            ? undefined
            : { ...row, projectId: row.projectId as ProjectId | null }
        }).pipe(Effect.orDie),
      deleteFile: (id) =>
        db.delete(files).where(eq(files.id, id)).pipe(Effect.asVoid, Effect.orDie),
      markOrphaned: (at) =>
        db
          .update(files)
          .set({ unreferencedAt: at })
          .where(and(isNull(files.unreferencedAt), fileOrphaned))
          .returning({ id: files.id })
          .pipe(
            Effect.map((marked) => marked.length),
            Effect.orDie,
          ),
      listUnreferencedBefore: (cutoff) =>
        db
          .select({ id: files.id })
          .from(files)
          .where(
            and(isNotNull(files.unreferencedAt), lt(files.unreferencedAt, cutoff), fileOrphaned),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as FileId)),
            Effect.orDie,
          ),
      lockStorageQuota: () =>
        db
          .execute(sql`select pg_advisory_xact_lock(hashtext('audit:storage-quota'))`)
          .pipe(Effect.asVoid, Effect.orDie),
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
      isWorkspaceLogo: (id) =>
        db
          .select({ id: entities.id })
          .from(workspace)
          .innerJoin(entities, eq(entities.id, workspace.logoFileId))
          .where(
            and(
              eq(workspace.logoFileId, id),
              eq(entities.type, "file"),
              isNull(entities.parentId),
              isNull(entities.projectId),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
    })
  }),
)
