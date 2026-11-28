/**
 * Chat writes over Postgres: channels, membership and grants (`ChannelStore`), and messages with
 * their reactions, pins, saves, thread followers and retention reads (`MessageStore`).
 */
import { ChannelStore, MessageStore } from "@audit/application/chat/ports"
import {
  accessEntries,
  channelMembers,
  channels,
  entities,
  messages,
  pins,
  reactions,
  references,
  savedMessages,
  teamMembers,
  threadFollowers,
  workspace,
} from "@audit/db/schema"
import type { ChannelId, EntityId, MessageId, ProjectId, UserId } from "@audit/domain/ids"
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"
import { uniqueViolation } from "../errors.ts"

const EMPTY_BODY = { type: "doc", content: [] }

export const ChannelStoreLive = Layer.effect(
  ChannelStore,
  Effect.gen(function* () {
    const db = yield* Db

    const deleteUserGrant = (resourceId: ChannelId, userId: UserId) =>
      db
        .delete(accessEntries)
        .where(
          and(
            eq(accessEntries.resourceId, resourceId),
            eq(accessEntries.principalType, "user"),
            eq(accessEntries.principalId, userId),
          ),
        )
        .pipe(Effect.asVoid, Effect.orDie)

    return ChannelStore.of({
      insertChannel: (channel) =>
        db
          .insert(channels)
          .values({ ...channel })
          .pipe(Effect.asVoid, Effect.catch(uniqueViolation)),

      updateChannel: (channelId, changes) =>
        db
          .update(channels)
          .set({ name: changes.name, topic: changes.topic })
          .where(eq(channels.id, channelId))
          .pipe(Effect.asVoid, Effect.catch(uniqueViolation)),

      updateArchivedAt: (channelId, archivedAt) =>
        db
          .update(channels)
          .set({ archivedAt })
          .where(eq(channels.id, channelId))
          .pipe(Effect.asVoid, Effect.orDie),

      lockDmKey: (dmKey) =>
        db
          .execute(sql`select pg_advisory_xact_lock(hashtext(${`audit:dm:${dmKey}`}))`)
          .pipe(Effect.asVoid, Effect.orDie),

      findChannelIdByDmKey: (dmKey) =>
        db
          .select({ id: channels.id })
          .from(channels)
          .where(eq(channels.dmKey, dmKey))
          .pipe(
            Effect.map(([row]) => row?.id as ChannelId | undefined),
            Effect.orDie,
          ),

      insertMember: (channelId, userId, role) =>
        db
          .insert(channelMembers)
          .values({ channelId, userId, role })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      deleteMember: (channelId, userId) =>
        db
          .delete(channelMembers)
          .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)))
          .pipe(Effect.asVoid, Effect.orDie),

      updateMemberNotify: (channelId, userId, level, mutedUntil) =>
        db
          .update(channelMembers)
          .set({ notifyLevel: level, mutedUntil })
          .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)))
          .pipe(Effect.asVoid, Effect.orDie),

      advanceLastRead: (channelId, userId, messageId) =>
        db
          .update(channelMembers)
          .set({
            lastReadMessageId: sql`greatest(${channelMembers.lastReadMessageId}, ${messageId}::uuid)`,
          })
          .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)))
          .pipe(Effect.asVoid, Effect.orDie),

      setUserGrant: (resourceId, userId, role, grantedBy) =>
        Effect.gen(function* () {
          yield* deleteUserGrant(resourceId, userId)
          yield* db
            .insert(accessEntries)
            .values({
              resourceId,
              principalType: "user",
              principalId: userId,
              principalRole: null,
              role,
              grantedBy,
            })
            .pipe(Effect.orDie)
        }),

      deleteUserGrant,

      setPublicRoleGrants: (channelId, grantedBy) =>
        Effect.gen(function* () {
          yield* db
            .delete(accessEntries)
            .where(
              and(eq(accessEntries.resourceId, channelId), eq(accessEntries.principalType, "role")),
            )
          yield* db.insert(accessEntries).values(
            (["owner", "admin", "member"] as const).map((principalRole) => ({
              resourceId: channelId,
              principalType: "role" as const,
              principalId: null,
              principalRole,
              role: "commenter" as const,
              grantedBy,
            })),
          )
        }).pipe(Effect.orDie),

      listTeamMemberIds: (teamId) =>
        db
          .select({ userId: teamMembers.userId })
          .from(teamMembers)
          .where(eq(teamMembers.teamId, teamId))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.userId as UserId)),
            Effect.orDie,
          ),
    })
  }),
)

export const MessageStoreLive = Layer.effect(
  MessageStore,
  Effect.gen(function* () {
    const db = yield* Db

    return MessageStore.of({
      insertMessage: (message) =>
        db
          .insert(messages)
          .values({ ...message })
          .pipe(Effect.asVoid, Effect.orDie),

      updateMessageBody: (messageId, body, bodyText, editedAt) =>
        db
          .update(messages)
          .set({ body, bodyText, editedAt })
          .where(eq(messages.id, messageId))
          .pipe(Effect.asVoid, Effect.orDie),

      tombstoneMessage: (messageId, deletedAt) =>
        db
          .update(messages)
          .set({ deletedAt, body: EMPTY_BODY, bodyText: "" })
          .where(eq(messages.id, messageId))
          .pipe(Effect.asVoid, Effect.orDie),

      deleteMessage: (messageId) =>
        db.delete(messages).where(eq(messages.id, messageId)).pipe(Effect.asVoid, Effect.orDie),

      addReply: (rootId, at) =>
        db
          .update(messages)
          .set({ replyCount: sql`${messages.replyCount} + 1`, lastReplyAt: at })
          .where(eq(messages.id, rootId))
          .pipe(Effect.asVoid, Effect.orDie),

      removeReply: (rootId) =>
        db
          .update(messages)
          .set({ replyCount: sql`greatest(${messages.replyCount} - 1, 0)` })
          .where(eq(messages.id, rootId))
          .pipe(Effect.asVoid, Effect.orDie),

      findMessageContent: (messageId) =>
        db
          .select({
            body: messages.body,
            bodyText: messages.bodyText,
            deletedAt: messages.deletedAt,
          })
          .from(messages)
          .where(eq(messages.id, messageId))
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),

      listLiveReplyBodies: (rootId) =>
        db
          .select({ body: messages.body })
          .from(messages)
          .where(and(eq(messages.threadRootId, rootId), isNull(messages.deletedAt)))
          .orderBy(asc(messages.id))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.body as unknown)),
            Effect.orDie,
          ),

      hasReplies: (messageId) =>
        db
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.threadRootId, messageId))
          .limit(1)
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),

      insertReaction: (messageId, userId, emoji) =>
        db
          .insert(reactions)
          .values({ messageId, userId, emoji })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      deleteReaction: (messageId, userId, emoji) =>
        db
          .delete(reactions)
          .where(
            and(
              eq(reactions.messageId, messageId),
              eq(reactions.userId, userId),
              eq(reactions.emoji, emoji),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),

      deleteReactions: (messageId) =>
        db
          .delete(reactions)
          .where(eq(reactions.messageId, messageId))
          .pipe(Effect.asVoid, Effect.orDie),

      insertPin: (channelId, messageId, pinnedBy, pinnedAt) =>
        db
          .insert(pins)
          .values({ channelId, messageId, pinnedBy, pinnedAt })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      deletePin: (channelId, messageId) =>
        db
          .delete(pins)
          .where(and(eq(pins.messageId, messageId), eq(pins.channelId, channelId)))
          .pipe(Effect.asVoid, Effect.orDie),

      deletePins: (messageId) =>
        db.delete(pins).where(eq(pins.messageId, messageId)).pipe(Effect.asVoid, Effect.orDie),

      insertSave: (userId, messageId, savedAt) =>
        db
          .insert(savedMessages)
          .values({ userId, messageId, savedAt })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      deleteSave: (userId, messageId) =>
        db
          .delete(savedMessages)
          .where(and(eq(savedMessages.userId, userId), eq(savedMessages.messageId, messageId)))
          .pipe(Effect.asVoid, Effect.orDie),

      deleteSaves: (messageId) =>
        db
          .delete(savedMessages)
          .where(eq(savedMessages.messageId, messageId))
          .pipe(Effect.asVoid, Effect.orDie),

      insertThreadFollower: (rootId, userId) =>
        db
          .insert(threadFollowers)
          .values({ rootId, userId, lastReadId: null })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      upsertThreadFollower: (rootId, userId, lastReadId) =>
        db
          .insert(threadFollowers)
          .values({ rootId, userId, lastReadId })
          .onConflictDoUpdate({
            target: [threadFollowers.rootId, threadFollowers.userId],
            set: { lastReadId },
          })
          .pipe(Effect.asVoid, Effect.orDie),

      advanceThreadRead: (rootId, userId, messageId) =>
        db
          .insert(threadFollowers)
          .values({ rootId, userId, lastReadId: messageId })
          .onConflictDoUpdate({
            target: [threadFollowers.rootId, threadFollowers.userId],
            set: {
              lastReadId: sql`greatest(${threadFollowers.lastReadId}, ${messageId}::uuid)`,
            },
          })
          .pipe(Effect.asVoid, Effect.orDie),

      deleteThreadFollower: (rootId, userId) =>
        db
          .delete(threadFollowers)
          .where(and(eq(threadFollowers.rootId, rootId), eq(threadFollowers.userId, userId)))
          .pipe(Effect.asVoid, Effect.orDie),

      listThreadFollowerIds: (rootId) =>
        db
          .select({ userId: sql<UserId>`${threadFollowers.userId}` })
          .from(threadFollowers)
          .where(eq(threadFollowers.rootId, rootId))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.userId)),
            Effect.orDie,
          ),

      deleteReferencesFrom: (messageId) =>
        db
          .delete(references)
          .where(eq(references.sourceId, messageId))
          .pipe(Effect.asVoid, Effect.orDie),

      deleteReferencesOf: (messageId) =>
        db
          .delete(references)
          .where(or(eq(references.sourceId, messageId), eq(references.targetId, messageId)))
          .pipe(Effect.asVoid, Effect.orDie),

      findMessageRetentionDays: () =>
        db
          .select({ settings: workspace.settings })
          .from(workspace)
          .pipe(
            Effect.map(([row]) => {
              const settings = row?.settings as { messageRetentionDays?: number | null } | undefined
              return settings?.messageRetentionDays ?? null
            }),
            Effect.orDie,
          ),

      listRetentionCandidates: (cutoff, limit) =>
        db
          .select({
            id: messages.id,
            channelId: messages.channelId,
            projectId: channels.projectId,
            threadRootId: messages.threadRootId,
          })
          .from(messages)
          .innerJoin(entities, eq(entities.id, messages.id))
          .innerJoin(channels, eq(channels.id, messages.channelId))
          .where(
            and(
              lt(entities.createdAt, cutoff),
              sql`not exists (select 1 from ${pins} where ${pins.messageId} = ${messages.id})`,
              // A tombstone that still anchors replies is already handled.
              sql`(${messages.deletedAt} is null or not exists (select 1 from ${messages} as replies where replies.thread_root_id = ${messages.id}))`,
            ),
          )
          .orderBy(sql`${messages.threadRootId} is null`, asc(messages.id))
          .limit(limit)
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                id: row.id as MessageId,
                channelId: row.channelId as ChannelId,
                projectId: row.projectId as ProjectId | null,
                threadRootId: row.threadRootId as MessageId | null,
              })),
            ),
            Effect.orDie,
          ),

      findSpaceEntityId: () =>
        db
          .select({ id: entities.id })
          .from(entities)
          .where(eq(entities.type, "space"))
          .limit(1)
          .pipe(
            Effect.map(([row]) => row?.id as EntityId | undefined),
            Effect.orDie,
          ),
    })
  }),
)
