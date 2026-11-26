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
      findChannel: (channelId) =>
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
          .where(eq(channels.id, channelId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : {
                    ...row,
                    id: channelId,
                    projectId: row.projectId as ProjectId | null,
                    createdBy: row.createdBy as UserId | null,
                  },
            ),
            Effect.orDie,
          ),

      findMember: (channelId, userId) =>
        db
          .select({
            role: channelMembers.role,
            notifyLevel: channelMembers.notifyLevel,
            mutedUntil: channelMembers.mutedUntil,
            lastReadMessageId: channelMembers.lastReadMessageId,
          })
          .from(channelMembers)
          .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { ...row, lastReadMessageId: row.lastReadMessageId as MessageId | null },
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

      listOtherMembers: (channelId, viewerId) =>
        db
          .select({ id: channelMembers.userId, name: userProfiles.displayName })
          .from(channelMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, channelMembers.userId))
          .where(and(eq(channelMembers.channelId, channelId), ne(channelMembers.userId, viewerId)))
          .pipe(
            Effect.map((rows) => rows.map((row) => ({ id: row.id as UserId, name: row.name }))),
            Effect.orDie,
          ),

      listMemberChannelIds: (userId) =>
        db
          .select({ channelId: channelMembers.channelId })
          .from(channelMembers)
          .where(eq(channelMembers.userId, userId))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.channelId as ChannelId)),
            Effect.orDie,
          ),

      listPublicChannelIds: () =>
        db
          .select({ id: channels.id })
          .from(channels)
          .where(and(eq(channels.kind, "public"), isNull(channels.archivedAt)))
          .orderBy(asc(channels.name))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as ChannelId)),
            Effect.orDie,
          ),

      countUnread: (viewerId, channelId, lastRead) =>
        Effect.gen(function* () {
          const [unread] = yield* db
            .select({ n: sql<number>`count(*)::int` })
            .from(messages)
            .where(
              and(
                eq(messages.channelId, channelId),
                isNull(messages.threadRootId),
                isNull(messages.deletedAt),
                ne(messages.authorId, viewerId),
                lastRead === null ? undefined : gt(messages.id, lastRead),
              ),
            )
          const [mentioned] = yield* db
            .select({ n: sql<number>`count(*)::int` })
            .from(references)
            .innerJoin(messages, eq(messages.id, references.sourceId))
            .where(
              and(
                eq(references.kind, "mention"),
                eq(references.targetId, viewerId),
                eq(messages.channelId, channelId),
                lastRead === null ? undefined : gt(messages.id, lastRead),
              ),
            )
          return { unread: unread?.n ?? 0, mentions: mentioned?.n ?? 0 }
        }).pipe(Effect.orDie),

      findLastMessageAt: (channelId) =>
        db
          .select({ at: entities.createdAt })
          .from(messages)
          .innerJoin(entities, eq(entities.id, messages.id))
          .where(eq(messages.channelId, channelId))
          .orderBy(desc(entities.createdAt))
          .limit(1)
          .pipe(
            Effect.map(([row]) => row?.at ?? null),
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
