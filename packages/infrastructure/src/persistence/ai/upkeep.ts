/**
 * Weekly project digests and doc upkeep suggestions: the rows they read and write.
 */
import { AiUpkeepStore } from "@audit/application/ai/ports"
import {
  channels,
  comments,
  docs,
  entities,
  messages,
  projects,
  references,
  tasks,
  user,
} from "@audit/db/schema"
import type { ChannelId, DocId, EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"
import { visibleTo } from "../access.ts"

/**
 * Nothing from the task up to, but not including, its project is restricted. Restricted items keep
 * their own audience, so the public channel's readers may not see them even when the author can.
 * The project itself is excluded: its channel is already scoped to the project's members.
 */
const unrestrictedChain = (projectId: ProjectId) => sql`not exists (
  with recursive digest_chain as (
    select e.id, e.parent_id, e.restricted from entities e where e.id = ${entities.id}
    union all
    select p.id, p.parent_id, p.restricted
    from digest_chain c join entities p on p.id = c.parent_id
  ) cycle id set is_cycle using visited
  select 1 from digest_chain c where c.restricted and c.id <> ${projectId}
)`

export const AiUpkeepStoreLive = Layer.effect(
  AiUpkeepStore,
  Effect.gen(function* () {
    const db = yield* Db
    return AiUpkeepStore.of({
      setProjectDigest: (projectId, enabled, enabledBy) =>
        db
          .update(projects)
          .set({ aiDigest: enabled, aiDigestEnabledBy: enabledBy })
          .where(eq(projects.id, projectId))
          .pipe(Effect.asVoid, Effect.orDie),
      findDigestProject: (projectId) =>
        db
          .select({
            id: projects.id,
            aiDigest: projects.aiDigest,
            enabledBy: projects.aiDigestEnabledBy,
          })
          .from(projects)
          .where(eq(projects.id, projectId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : {
                    id: row.id as ProjectId,
                    aiDigest: row.aiDigest,
                    enabledBy: row.enabledBy as UserId | null,
                  },
            ),
            Effect.orDie,
          ),
      listDigestProjectIds: db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.aiDigest, true))
        .pipe(
          Effect.map((rows) => rows.map((row) => row.id as ProjectId)),
          Effect.orDie,
        ),
      findDigestChannel: (projectId) =>
        db
          .select({ id: channels.id })
          .from(channels)
          .innerJoin(entities, eq(entities.id, channels.id))
          .where(
            and(
              eq(channels.projectId, projectId),
              eq(channels.kind, "public"),
              isNull(entities.deletedAt),
            ),
          )
          .orderBy(entities.createdAt)
          .limit(1)
          .pipe(
            Effect.map(([row]) => row?.id as ChannelId | undefined),
            Effect.orDie,
          ),
      listDigestTasks: (viewer, projectId, since, limit) =>
        db
          .select({ id: entities.id, title: entities.title })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(
            and(
              eq(tasks.projectId, projectId),
              isNull(entities.deletedAt),
              gte(entities.updatedAt, since),
              visibleTo(viewer, sql`${entities.id}`),
              unrestrictedChain(projectId),
            ),
          )
          .orderBy(desc(entities.updatedAt))
          .limit(limit)
          .pipe(
            Effect.map((rows) => rows.map((row) => ({ id: row.id as EntityId, title: row.title }))),
            Effect.orDie,
          ),
      insertDigestMessage: (message) =>
        db
          .insert(messages)
          .values({
            id: message.id,
            channelId: message.channelId,
            authorId: message.authorId,
            body: message.body,
            bodyText: message.bodyText,
            generatedBy: "ai_digest",
          })
          .pipe(Effect.asVoid, Effect.orDie),
      listDocsLinkingTo: (entityId) =>
        db
          .selectDistinct({ id: docs.id })
          .from(references)
          .innerJoin(docs, eq(docs.id, references.sourceId))
          .where(eq(references.targetId, entityId))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as DocId)),
            Effect.orDie,
          ),
      findDoc: (docId) =>
        db
          .select({ content: docs.content, projectId: docs.projectId })
          .from(docs)
          .where(eq(docs.id, docId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { content: row.content, projectId: row.projectId as ProjectId | null },
            ),
            Effect.orDie,
          ),
      findUpkeepDoc: (docId) =>
        db
          .select({
            content: docs.content,
            contentText: docs.contentText,
            lastEditedBy: docs.lastEditedBy,
            ownerUserId: docs.ownerUserId,
          })
          .from(docs)
          .innerJoin(entities, eq(entities.id, docs.id))
          .where(and(eq(docs.id, docId), isNull(entities.deletedAt)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : {
                    content: row.content,
                    contentText: row.contentText,
                    lastEditedBy: row.lastEditedBy as UserId | null,
                    ownerUserId: row.ownerUserId as UserId | null,
                  },
            ),
            Effect.orDie,
          ),
      listReaders: (entityId) =>
        db
          .select({ id: user.id })
          .from(user)
          .where(visibleTo(sql`${user.id}`, sql`${entityId}`))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as UserId)),
            Effect.orDie,
          ),
      listLinkedSources: (viewer, docId) =>
        db
          .select({
            id: entities.id,
            title: entities.title,
            searchText: entities.searchText,
          })
          .from(references)
          .innerJoin(entities, eq(entities.id, references.targetId))
          .where(
            and(
              eq(references.sourceId, docId),
              isNull(entities.deletedAt),
              visibleTo(viewer, sql`${entities.id}`),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => ({ ...row, id: row.id as EntityId }))),
            Effect.orDie,
          ),
      listVisibleIds: (viewer, ids) =>
        db
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(inArray(entities.id, [...ids]), visibleTo(sql`${viewer}`, sql`${entities.id}`)),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as EntityId)),
            Effect.orDie,
          ),
      listOpenSuggestionQuotes: (docId) =>
        db
          .select({ quote: sql<string>`${comments.ai}->>'quote'` })
          .from(comments)
          .where(
            and(
              eq(comments.targetId, docId),
              sql`${comments.ai}->>'kind' = 'doc_upkeep'`,
              sql`${comments.ai}->>'status' = 'open'`,
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.quote)),
            Effect.orDie,
          ),
      insertSuggestion: (suggestion) =>
        db
          .insert(comments)
          .values({
            id: suggestion.id,
            targetId: suggestion.docId,
            authorId: suggestion.authorId,
            anchor: { quote: suggestion.quote },
            body: suggestion.body,
            bodyText: suggestion.bodyText,
            ai: suggestion.ai,
          })
          .pipe(Effect.asVoid, Effect.orDie),
      findSuggestion: (commentId) =>
        db
          .select({ targetId: comments.targetId, ai: comments.ai })
          .from(comments)
          .where(eq(comments.id, commentId))
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),
      resolveSuggestion: (commentId, ai) =>
        db
          .update(comments)
          .set({ ai, resolvedAt: new Date() })
          .where(eq(comments.id, commentId))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
