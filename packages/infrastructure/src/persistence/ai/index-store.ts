/**
 * The embedding index: the source text of indexable entities, their chunks and vectors.
 */
import { AiIndexStore, type IndexedEntity } from "@audit/application/ai/ports"
import { sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"

export const AiIndexStoreLive = Layer.effect(
  AiIndexStore,
  Effect.gen(function* () {
    const db = yield* Db
    return AiIndexStore.of({
      findIndexTarget: (entityId) =>
        db
          .execute<{ id: string }>(
            sql`select coalesce(thread_root_id, id) as id from messages where id = ${entityId}`,
          )
          .pipe(
            Effect.map((result) => result.rows[0]?.id ?? entityId),
            Effect.orDie,
          ),
      findIndexedEntity: (entityId) =>
        db
          .execute<{ id: string; type: string; title: string; deleted_at: Date | null }>(
            sql`select id, type, title, deleted_at from entities where id = ${entityId}`,
          )
          .pipe(
            Effect.map((result): IndexedEntity | undefined => {
              const row = result.rows[0]
              return row === undefined
                ? undefined
                : { id: row.id, type: row.type, title: row.title, deletedAt: row.deleted_at }
            }),
            Effect.orDie,
          ),
      findDocContent: (docId) =>
        db.execute<{ content: unknown }>(sql`select content from docs where id = ${docId}`).pipe(
          Effect.map((result) => result.rows[0]),
          Effect.orDie,
        ),
      findTaskDescription: (taskId) =>
        db
          .execute<{ description: unknown }>(
            sql`select description from tasks where id = ${taskId}`,
          )
          .pipe(
            Effect.map((result) => result.rows[0]),
            Effect.orDie,
          ),
      listRecentTaskComments: (taskId) =>
        db
          .execute<{ body_text: string }>(sql`
            select c.body_text from comments c
            join entities e on e.id = c.id
            where c.target_id = ${taskId} and e.deleted_at is null
            order by e.created_at desc limit 5`)
          .pipe(
            Effect.map((result) => result.rows.map((row) => row.body_text)),
            Effect.orDie,
          ),
      findMessageSource: (messageId) =>
        db
          .execute<{ body_text: string; thread_root_id: string | null; deleted_at: Date | null }>(
            sql`select body_text, thread_root_id, deleted_at from messages where id = ${messageId}`,
          )
          .pipe(
            Effect.map((result) => {
              const row = result.rows[0]
              return row === undefined
                ? undefined
                : {
                    bodyText: row.body_text,
                    threadRootId: row.thread_root_id,
                    deletedAt: row.deleted_at,
                  }
            }),
            Effect.orDie,
          ),
      listThreadReplies: (rootId) =>
        db
          .execute<{ body_text: string }>(sql`
            select m.body_text from messages m
            join entities e on e.id = m.id
            where m.thread_root_id = ${rootId} and m.deleted_at is null
            order by e.created_at`)
          .pipe(
            Effect.map((result) => result.rows.map((row) => row.body_text)),
            Effect.orDie,
          ),
      findEventSource: (eventId) =>
        db
          .execute<{ location: string; description: unknown }>(
            sql`select location, description from events where id = ${eventId}`,
          )
          .pipe(
            Effect.map((result) => result.rows[0]),
            Effect.orDie,
          ),
      listLiveEntityIds: (types) =>
        db
          .execute<{ id: string }>(sql`
            select id from entities
            where deleted_at is null and type in (${sql.join(
              types.map((t) => sql`${t}`),
              sql`, `,
            )})`)
          .pipe(
            Effect.map((result) => result.rows.map((row) => row.id)),
            Effect.orDie,
          ),
      deleteAllEmbeddings: db
        .execute(sql`delete from embeddings`)
        .pipe(Effect.asVoid, Effect.orDie),
      setVectorDimensions: (dimensions) =>
        db
          .execute(
            sql`alter table embeddings alter column vector type halfvec(${sql.raw(String(dimensions))})`,
          )
          .pipe(Effect.asVoid, Effect.orDie),
      deleteChunksFrom: (entityId, fromChunk) =>
        db
          .execute(
            sql`delete from embeddings where entity_id = ${entityId} and chunk >= ${fromChunk}`,
          )
          .pipe(Effect.asVoid, Effect.orDie),
      upsertChunk: (entityId, item) =>
        db
          .execute(sql`
            insert into embeddings (entity_id, chunk, text, anchor, heading, content_hash)
            values (${entityId}, ${item.chunk}, ${item.text}, ${item.anchor}, ${item.heading},
              ${item.hash})
            on conflict (entity_id, chunk) do update set
              text = excluded.text,
              anchor = excluded.anchor,
              heading = excluded.heading,
              vector = case when embeddings.content_hash = excluded.content_hash
                then embeddings.vector else null end,
              model = case when embeddings.content_hash = excluded.content_hash
                then embeddings.model else null end,
              content_hash = excluded.content_hash`)
          .pipe(Effect.asVoid, Effect.orDie),
      listEmbeddedChunks: (entityId, model) =>
        db
          .execute<{ chunk: number; content_hash: string }>(sql`
            select chunk, content_hash from embeddings
            where entity_id = ${entityId} and model = ${model} and vector is not null`)
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({ chunk: row.chunk, hash: row.content_hash })),
            ),
            Effect.orDie,
          ),
      storeVector: (entityId, model, { chunk, hash, vector }) =>
        db
          .execute(sql`
            update embeddings set vector = ${`[${vector.join(",")}]`}::halfvec, model = ${model}
            where entity_id = ${entityId} and chunk = ${chunk} and content_hash = ${hash}`)
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
