/**
 * Chat read models over Postgres: channels, membership, message pages, reactions, pins, saves and
 * thread follows.
 */
import { ChatReads, type MessageFilter } from "@audit/application/chat/ports"
import {
  channelMembers,
  channels,
  entities,
  messages,
  pins,
  reactions,
  references,
  savedMessages,
  threadFollowers,
  userProfiles,
} from "@audit/db/schema"
import type { ChannelId, MessageId, ProjectId, UserId } from "@audit/domain/ids"
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"
import { visibilityCondition } from "../authz.ts"

/** The SQL condition for a `MessageFilter`; absent fields add no condition. */
const messageCondition = (filter: MessageFilter) =>
  and(
    filter.id === undefined ? undefined : eq(messages.id, filter.id),
    filter.ids === undefined ? undefined : inArray(messages.id, [...filter.ids]),
    filter.channelId === undefined ? undefined : eq(messages.channelId, filter.channelId),
    filter.topLevelOnly === true ? isNull(messages.threadRootId) : undefined,
    filter.threadRootId === undefined ? undefined : eq(messages.threadRootId, filter.threadRootId),
    filter.before === undefined ? undefined : lt(messages.id, filter.before),
    filter.after === undefined ? undefined : gt(messages.id, filter.after),
    filter.visibleTo === undefined
      ? undefined
      : visibilityCondition(filter.visibleTo, sql`${messages.channelId}`),
  )

export const ChatReadsLive = Layer.effect(
  ChatReads,
  Effect.gen(function* () {
    const db = yield* Db

    return ChatReads.of({
      listChannels: (channelIds) =>
        db
          .select({
            id: channels.id,
            kind: channels.kind,
            name: channels.name,
            topic: channels.topic,
            projectId: channels.projectId,
            archivedAt: channels.archivedAt,
            dmKey: channels.dmKey,
            createdBy: channels.createdBy,
            version: entities.version,
          })
          .from(channels)
          .innerJoin(entities, eq(entities.id, channels.id))
          .where(inArray(channels.id, [...channelIds]))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                ...row,
                id: row.id as ChannelId,
                projectId: row.projectId as ProjectId | null,
                createdBy: row.createdBy as UserId | null,
              })),
            ),
            Effect.orDie,
          ),

      listMemberships: (userId, channelIds) =>
        db
          .select({
            channelId: channelMembers.channelId,
            role: channelMembers.role,
            notifyLevel: channelMembers.notifyLevel,
            mutedUntil: channelMembers.mutedUntil,
            lastReadMessageId: channelMembers.lastReadMessageId,
          })
          .from(channelMembers)
          .where(
            and(
              inArray(channelMembers.channelId, [...channelIds]),
              eq(channelMembers.userId, userId),
            ),
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                ...row,
                channelId: row.channelId as ChannelId,
                lastReadMessageId: row.lastReadMessageId as MessageId | null,
              })),
            ),
            Effect.orDie,
          ),

      listMembers: (channelId) =>
        db
          .select({
            userId: sql<UserId>`${channelMembers.userId}`,
            name: userProfiles.displayName,
            role: channelMembers.role,
            notifyLevel: channelMembers.notifyLevel,
            mutedUntil: channelMembers.mutedUntil,
          })
          .from(channelMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, channelMembers.userId))
          .where(eq(channelMembers.channelId, channelId))
          .pipe(Effect.orDie),

      listOtherMembers: (channelIds, viewerId) =>
        db
          .select({
            channelId: channelMembers.channelId,
            id: channelMembers.userId,
            name: userProfiles.displayName,
          })
          .from(channelMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, channelMembers.userId))
          .where(
            and(
              inArray(channelMembers.channelId, [...channelIds]),
              ne(channelMembers.userId, viewerId),
            ),
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                channelId: row.channelId as ChannelId,
                id: row.id as UserId,
                name: row.name,
              })),
            ),
            Effect.orDie,
          ),

      listMemberChannelIds: (viewer, userId) =>
        db
          .select({ channelId: channelMembers.channelId })
          .from(channelMembers)
          .innerJoin(entities, eq(entities.id, channelMembers.channelId))
          .where(
            and(
              eq(channelMembers.userId, userId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${channelMembers.channelId}`),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.channelId as ChannelId)),
            Effect.orDie,
          ),

      listChannelIdsOfKind: (userId, kind) =>
        db
          .select({ channelId: channelMembers.channelId })
          .from(channelMembers)
          .innerJoin(channels, eq(channels.id, channelMembers.channelId))
          .innerJoin(entities, eq(entities.id, channelMembers.channelId))
          .where(
            and(
              eq(channelMembers.userId, userId),
              eq(channels.kind, kind),
              isNull(entities.deletedAt),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.channelId as ChannelId)),
            Effect.orDie,
          ),

      listPublicChannelIds: (viewer) =>
        db
          .select({ id: channels.id })
          .from(channels)
          .innerJoin(entities, eq(entities.id, channels.id))
          .where(
            and(
              eq(channels.kind, "public"),
              isNull(channels.archivedAt),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${channels.id}`),
            ),
          )
          .orderBy(asc(channels.name))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as ChannelId)),
            Effect.orDie,
          ),

      countUnread: (viewerId, channelIds) =>
        Effect.gen(function* () {
          const membership = and(
            eq(channelMembers.channelId, messages.channelId),
            eq(channelMembers.userId, viewerId),
          )
          const afterLastRead = sql`(${channelMembers.lastReadMessageId} is null or ${messages.id} > ${channelMembers.lastReadMessageId})`
          const unread = yield* db
            .select({ channelId: messages.channelId, n: sql<number>`count(*)::int` })
            .from(messages)
            .innerJoin(channelMembers, membership)
            .where(
              and(
                inArray(messages.channelId, [...channelIds]),
                isNull(messages.threadRootId),
                isNull(messages.deletedAt),
                ne(messages.authorId, viewerId),
                afterLastRead,
              ),
            )
            .groupBy(messages.channelId)
          const mentioned = yield* db
            .select({ channelId: messages.channelId, n: sql<number>`count(*)::int` })
            .from(references)
            .innerJoin(messages, eq(messages.id, references.sourceId))
            .innerJoin(channelMembers, membership)
            .where(
              and(
                eq(references.kind, "mention"),
                eq(references.targetId, viewerId),
                inArray(messages.channelId, [...channelIds]),
                afterLastRead,
              ),
            )
            .groupBy(messages.channelId)
          const counts = new Map<ChannelId, { unread: number; mentions: number }>()
          for (const row of unread) {
            counts.set(row.channelId as ChannelId, { unread: row.n, mentions: 0 })
          }
          for (const row of mentioned) {
            const channelId = row.channelId as ChannelId
            counts.set(channelId, { unread: counts.get(channelId)?.unread ?? 0, mentions: row.n })
          }
          return [...counts].map(([channelId, count]) => ({ channelId, ...count }))
        }).pipe(Effect.orDie),

      // Message entities are parented to their channel; `entities_message_parent_created_idx`
      // finds each channel's newest one without reading its other messages.
      listLastMessageAt: (channelIds) =>
        db
          .select({
            channelId: channels.id,
            at: sql<Date | null>`(
              select e.created_at from ${entities} e
              join ${messages} m on m.id = e.id and m.channel_id = ${channels}.id
              where e.parent_id = ${channels}.id and e.type = 'message'
              order by e.created_at desc
              limit 1
            )`.mapWith(entities.createdAt),
          })
          .from(channels)
          .where(inArray(channels.id, [...channelIds]))
          .pipe(
            Effect.map((rows) =>
              rows.flatMap((row) =>
                row.at === null ? [] : [{ channelId: row.channelId as ChannelId, at: row.at }],
              ),
            ),
            Effect.orDie,
          ),

      countPins: (channelId) =>
        db
          .select({ n: sql<number>`count(*)::int` })
          .from(pins)
          .where(eq(pins.channelId, channelId))
          .pipe(
            Effect.map(([row]) => row?.n ?? 0),
            Effect.orDie,
          ),

      findMessage: (messageId) =>
        db
          .select({
            id: messages.id,
            channelId: messages.channelId,
            threadRootId: messages.threadRootId,
            authorId: messages.authorId,
            deletedAt: messages.deletedAt,
            version: entities.version,
          })
          .from(messages)
          .innerJoin(entities, eq(entities.id, messages.id))
          .where(eq(messages.id, messageId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : {
                    ...row,
                    id: messageId,
                    channelId: row.channelId as ChannelId,
                    threadRootId: row.threadRootId as MessageId | null,
                    authorId: row.authorId as UserId,
                  },
            ),
            Effect.orDie,
          ),

      listMessages: (filter, order, limit) =>
        db
          .select({
            id: messages.id,
            channelId: messages.channelId,
            threadRootId: messages.threadRootId,
            authorId: messages.authorId,
            authorName: userProfiles.displayName,
            body: messages.body,
            bodyText: messages.bodyText,
            editedAt: messages.editedAt,
            deletedAt: messages.deletedAt,
            replyCount: messages.replyCount,
            lastReplyAt: messages.lastReplyAt,
            createdAt: entities.createdAt,
            version: entities.version,
          })
          .from(messages)
          .innerJoin(entities, eq(entities.id, messages.id))
          .innerJoin(userProfiles, eq(userProfiles.userId, messages.authorId))
          .where(messageCondition(filter))
          .orderBy(order === "asc" ? asc(messages.id) : desc(messages.id))
          .limit(limit)
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                ...row,
                id: row.id as MessageId,
                channelId: row.channelId as ChannelId,
                threadRootId: row.threadRootId as MessageId | null,
                authorId: row.authorId as UserId,
              })),
            ),
            Effect.orDie,
          ),

      listReactions: (messageIds, viewerId) =>
        db
          .select({
            messageId: reactions.messageId,
            emoji: reactions.emoji,
            count: sql<number>`count(*)::int`,
            mine: sql<boolean>`bool_or(${reactions.userId} = ${viewerId})`,
          })
          .from(reactions)
          .where(inArray(reactions.messageId, [...messageIds]))
          .groupBy(reactions.messageId, reactions.emoji)
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                messageId: row.messageId as MessageId,
                emoji: row.emoji,
                count: row.count,
                mine: row.mine === true,
              })),
            ),
            Effect.orDie,
          ),

      listPinnedAmong: (messageIds) =>
        db
          .select({ messageId: pins.messageId })
          .from(pins)
          .where(inArray(pins.messageId, [...messageIds]))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.messageId as MessageId)),
            Effect.orDie,
          ),

      listSavedAmong: (userId, messageIds) =>
        db
          .select({ messageId: savedMessages.messageId })
          .from(savedMessages)
          .where(
            and(
              eq(savedMessages.userId, userId),
              inArray(savedMessages.messageId, [...messageIds]),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.messageId as MessageId)),
            Effect.orDie,
          ),

      listChannelPins: (channelId) =>
        db
          .select({ messageId: pins.messageId })
          .from(pins)
          .where(eq(pins.channelId, channelId))
          .orderBy(desc(pins.pinnedAt))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.messageId as MessageId)),
            Effect.orDie,
          ),

      listSavedMessageIds: (userId) =>
        db
          .select({ messageId: savedMessages.messageId })
          .from(savedMessages)
          .where(eq(savedMessages.userId, userId))
          .orderBy(desc(savedMessages.savedAt))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.messageId as MessageId)),
            Effect.orDie,
          ),

      findThreadFollower: (rootId, userId) =>
        db
          .select({ lastReadId: threadFollowers.lastReadId })
          .from(threadFollowers)
          .where(and(eq(threadFollowers.rootId, rootId), eq(threadFollowers.userId, userId)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined ? undefined : { lastReadId: row.lastReadId as MessageId | null },
            ),
            Effect.orDie,
          ),

      listFollowedThreads: (userId) =>
        db
          .select({ rootId: threadFollowers.rootId, lastReadId: threadFollowers.lastReadId })
          .from(threadFollowers)
          .where(eq(threadFollowers.userId, userId))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                rootId: row.rootId as MessageId,
                lastReadId: row.lastReadId as MessageId | null,
              })),
            ),
            Effect.orDie,
          ),

      countUnreadReplies: (rootId, viewerId, lastReadId) =>
        db
          .select({ n: sql<number>`count(*)::int` })
          .from(messages)
          .where(
            and(
              eq(messages.threadRootId, rootId),
              ne(messages.authorId, viewerId),
              isNull(messages.deletedAt),
              lastReadId === null ? undefined : gt(messages.id, lastReadId),
            ),
          )
          .pipe(
            Effect.map(([row]) => row?.n ?? 0),
            Effect.orDie,
          ),
    })
  }),
)
