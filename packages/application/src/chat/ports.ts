/**
 * Chat persistence ports: channels and their membership (`ChannelStore`), messages and everything
 * hanging off them (`MessageStore`), and the read models behind the chat queries (`ChatReads`).
 */
import type { Actor } from "@audit/domain/actor"
import type { ChannelKind, ChannelRole, NotifyLevel } from "@audit/domain/chat/schema"
import type { ChannelId, EntityId, MessageId, ProjectId, TeamId, UserId } from "@audit/domain/ids"
import { Context, type Effect } from "effect"
import type { UniqueViolation } from "../shared/persistence.ts"

/** A channel joined with its entity version. */
export interface ChannelRow {
  readonly id: ChannelId
  readonly kind: ChannelKind
  readonly name: string
  readonly topic: string
  readonly projectId: ProjectId | null
  readonly archivedAt: Date | null
  readonly dmKey: string | null
  readonly createdBy: UserId | null
  readonly version: number
}

/** A message joined with its entity version. */
export interface MessageRow {
  readonly id: MessageId
  readonly channelId: ChannelId
  readonly threadRootId: MessageId | null
  readonly authorId: UserId
  readonly deletedAt: Date | null
  readonly version: number
}

/** The viewer's own membership row in a channel. */
export interface ChannelMembership {
  readonly role: ChannelRole
  readonly notifyLevel: NotifyLevel
  readonly mutedUntil: Date | null
  readonly lastReadMessageId: MessageId | null
}

/** A channel member with their display name. */
export interface ChannelMemberListing {
  readonly userId: UserId
  readonly name: string
  readonly role: ChannelRole
  readonly notifyLevel: NotifyLevel
  readonly mutedUntil: Date | null
}

export interface NewChannel {
  readonly id: ChannelId
  readonly kind: ChannelKind
  readonly projectId: ProjectId | null
  readonly name: string
  readonly topic: string
  readonly dmKey?: string
  readonly createdBy: UserId
}

export interface NewMessage {
  readonly id: MessageId
  readonly channelId: ChannelId
  readonly threadRootId: MessageId | null
  readonly authorId: UserId
  readonly body: Record<string, unknown>
  readonly bodyText: string
}

/** A message with its author name and entity timestamps, before reactions, pins and saves. */
export interface MessageRecord {
  readonly id: MessageId
  readonly channelId: ChannelId
  readonly threadRootId: MessageId | null
  readonly authorId: UserId
  readonly authorName: string
  readonly body: unknown
  readonly bodyText: string
  readonly editedAt: Date | null
  readonly deletedAt: Date | null
  readonly replyCount: number
  readonly lastReplyAt: Date | null
  readonly createdAt: Date
  readonly version: number
}

/** Which messages `ChatReads.listMessages` returns; every given field must hold. */
export interface MessageFilter {
  readonly id?: MessageId
  readonly ids?: ReadonlyArray<MessageId>
  readonly channelId?: ChannelId
  /** Top-level messages only (no thread replies). */
  readonly topLevelOnly?: boolean
  readonly threadRootId?: MessageId
  /** Ids strictly before this one. */
  readonly before?: MessageId
  /** Ids strictly after this one. */
  readonly after?: MessageId
  /** Only messages in channels this actor can see. */
  readonly visibleTo?: Actor
}

export interface ReactionCount {
  readonly messageId: MessageId
  readonly emoji: string
  readonly count: number
  readonly mine: boolean
}

export interface MessageContent {
  readonly body: unknown
  readonly bodyText: string
  readonly deletedAt: Date | null
}

export interface RetentionCandidate {
  readonly id: MessageId
  readonly channelId: ChannelId
  readonly projectId: ProjectId | null
  readonly threadRootId: MessageId | null
}

export interface FollowedThread {
  readonly rootId: MessageId
  readonly lastReadId: MessageId | null
}

export interface ChannelStoreShape {
  readonly insertChannel: (channel: NewChannel) => Effect.Effect<void, UniqueViolation>
  readonly updateChannel: (
    channelId: ChannelId,
    changes: { readonly name: string; readonly topic: string },
  ) => Effect.Effect<void, UniqueViolation>
  readonly updateArchivedAt: (channelId: ChannelId, archivedAt: Date | null) => Effect.Effect<void>
  /**
   * Serializes opening the DM with these members. Must run inside `Transactions.withTransaction`;
   * takes a transaction-scoped advisory lock on the DM key.
   */
  readonly lockDmKey: (dmKey: string) => Effect.Effect<void>
  /** The DM or group DM with exactly these members (sorted, comma-joined ids). */
  readonly findChannelIdByDmKey: (dmKey: string) => Effect.Effect<ChannelId | undefined>
  /** Adds a member; an existing membership is left as it is. */
  readonly insertMember: (
    channelId: ChannelId,
    userId: UserId,
    role: ChannelRole,
  ) => Effect.Effect<void>
  readonly deleteMember: (channelId: ChannelId, userId: UserId) => Effect.Effect<void>
  readonly updateMemberNotify: (
    channelId: ChannelId,
    userId: UserId,
    level: NotifyLevel,
    mutedUntil: Date | null,
  ) => Effect.Effect<void>
  /** Moves the member's read marker to `messageId` unless it is already further. */
  readonly advanceLastRead: (
    channelId: ChannelId,
    userId: UserId,
    messageId: MessageId,
  ) => Effect.Effect<void>
  /** Replaces the user's access grant on the channel. */
  readonly setUserGrant: (
    channelId: ChannelId,
    userId: UserId,
    role: "commenter" | "manager",
    grantedBy: UserId,
  ) => Effect.Effect<void>
  readonly deleteUserGrant: (channelId: ChannelId, userId: UserId) => Effect.Effect<void>
  /** Replaces the role grants: owners, admins and members get `commenter`. */
  readonly setPublicRoleGrants: (channelId: ChannelId, grantedBy: UserId) => Effect.Effect<void>
  readonly listTeamMemberIds: (teamId: TeamId) => Effect.Effect<ReadonlyArray<UserId>>
}

export class ChannelStore extends Context.Service<ChannelStore, ChannelStoreShape>()(
  "@audit/application/ChannelStore",
) {}

export interface MessageStoreShape {
  readonly insertMessage: (message: NewMessage) => Effect.Effect<void>
  readonly updateMessageBody: (
    messageId: MessageId,
    body: Record<string, unknown>,
    bodyText: string,
    editedAt: Date,
  ) => Effect.Effect<void>
  /** Blanks the body and sets `deletedAt`; the row stays as an anchor. */
  readonly tombstoneMessage: (messageId: MessageId, deletedAt: Date) => Effect.Effect<void>
  readonly deleteMessage: (messageId: MessageId) => Effect.Effect<void>
  /** Counts one more reply on a thread root. */
  readonly addReply: (rootId: MessageId, at: Date) => Effect.Effect<void>
  /** Counts one reply less on a thread root, never below zero. */
  readonly removeReply: (rootId: MessageId) => Effect.Effect<void>
  readonly findMessageContent: (messageId: MessageId) => Effect.Effect<MessageContent | undefined>
  /** Bodies of the live replies of a thread, oldest first. */
  readonly listLiveReplyBodies: (rootId: MessageId) => Effect.Effect<ReadonlyArray<unknown>>
  readonly hasReplies: (messageId: MessageId) => Effect.Effect<boolean>
  /** Adds a reaction; an existing one is left as it is. */
  readonly insertReaction: (
    messageId: MessageId,
    userId: UserId,
    emoji: string,
  ) => Effect.Effect<void>
  readonly deleteReaction: (
    messageId: MessageId,
    userId: UserId,
    emoji: string,
  ) => Effect.Effect<void>
  readonly deleteReactions: (messageId: MessageId) => Effect.Effect<void>
  /** Pins a message; an existing pin is left as it is. */
  readonly insertPin: (
    channelId: ChannelId,
    messageId: MessageId,
    pinnedBy: UserId,
    pinnedAt: Date,
  ) => Effect.Effect<void>
  readonly deletePin: (channelId: ChannelId, messageId: MessageId) => Effect.Effect<void>
  readonly deletePins: (messageId: MessageId) => Effect.Effect<void>
  /** Saves a message; an existing save is left as it is. */
  readonly insertSave: (userId: UserId, messageId: MessageId, savedAt: Date) => Effect.Effect<void>
  readonly deleteSave: (userId: UserId, messageId: MessageId) => Effect.Effect<void>
  readonly deleteSaves: (messageId: MessageId) => Effect.Effect<void>
  /** Follows a thread with nothing read; an existing follow is left as it is. */
  readonly insertThreadFollower: (rootId: MessageId, userId: UserId) => Effect.Effect<void>
  /** Follows a thread with the read marker set to `lastReadId`, overwriting an existing one. */
  readonly upsertThreadFollower: (
    rootId: MessageId,
    userId: UserId,
    lastReadId: MessageId,
  ) => Effect.Effect<void>
  /** Follows a thread, moving the read marker to `messageId` unless it is already further. */
  readonly advanceThreadRead: (
    rootId: MessageId,
    userId: UserId,
    messageId: MessageId,
  ) => Effect.Effect<void>
  readonly deleteThreadFollower: (rootId: MessageId, userId: UserId) => Effect.Effect<void>
  readonly listThreadFollowerIds: (rootId: MessageId) => Effect.Effect<ReadonlyArray<UserId>>
  /** Removes the references a message makes. */
  readonly deleteReferencesFrom: (messageId: MessageId) => Effect.Effect<void>
  /** Removes the references a message makes and those made to it. */
  readonly deleteReferencesOf: (messageId: MessageId) => Effect.Effect<void>
  /** The workspace `messageRetentionDays` setting, `null` when unset. */
  readonly findMessageRetentionDays: () => Effect.Effect<number | null>
  /**
   * Up to `limit` messages created before `cutoff` that retention still has to handle: unpinned,
   * and not already a tombstone that keeps its replies. Replies come first.
   */
  readonly listRetentionCandidates: (
    cutoff: Date,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<RetentionCandidate>>
  /** The workspace space entity, which parents docs outside any project. */
  readonly findSpaceEntityId: () => Effect.Effect<EntityId | undefined>
}

export class MessageStore extends Context.Service<MessageStore, MessageStoreShape>()(
  "@audit/application/MessageStore",
) {}

/** The viewer's membership in one of several channels. */
export interface ChannelMembershipOf extends ChannelMembership {
  readonly channelId: ChannelId
}

export interface ChannelPerson {
  readonly channelId: ChannelId
  readonly id: UserId
  readonly name: string
}

export interface ChannelUnread {
  readonly channelId: ChannelId
  readonly unread: number
  readonly mentions: number
}

export interface ChannelLastMessage {
  readonly channelId: ChannelId
  readonly at: Date
}

export interface ChatReadsShape {
  /** These channels; unknown ids are absent. */
  readonly listChannels: (
    channelIds: ReadonlyArray<ChannelId>,
  ) => Effect.Effect<ReadonlyArray<ChannelRow>>
  /** The user's membership rows among these channels; channels they are not in are absent. */
  readonly listMemberships: (
    userId: UserId,
    channelIds: ReadonlyArray<ChannelId>,
  ) => Effect.Effect<ReadonlyArray<ChannelMembershipOf>>
  readonly listMembers: (channelId: ChannelId) => Effect.Effect<ReadonlyArray<ChannelMemberListing>>
  /** Members of these channels other than `viewerId`, with display names. */
  readonly listOtherMembers: (
    channelIds: ReadonlyArray<ChannelId>,
    viewerId: UserId,
  ) => Effect.Effect<ReadonlyArray<ChannelPerson>>
  /** Live channels `userId` belongs to that `viewer` can see. */
  readonly listMemberChannelIds: (
    viewer: Actor,
    userId: UserId,
  ) => Effect.Effect<ReadonlyArray<ChannelId>>
  /** Live channels of `kind` that `userId` belongs to, whoever can see them. */
  readonly listChannelIdsOfKind: (
    userId: UserId,
    kind: ChannelKind,
  ) => Effect.Effect<ReadonlyArray<ChannelId>>
  /** Unarchived, live public channels `viewer` can see, by name. */
  readonly listPublicChannelIds: (viewer: Actor) => Effect.Effect<ReadonlyArray<ChannelId>>
  /**
   * Per channel `viewerId` belongs to: unread top-level messages by others after their last read
   * message (all when none), and messages after it that mention them. Channels they are not in, or
   * with neither, are absent.
   */
  readonly countUnread: (
    viewerId: UserId,
    channelIds: ReadonlyArray<ChannelId>,
  ) => Effect.Effect<ReadonlyArray<ChannelUnread>>
  /** When the newest message of each channel was created; channels without one are absent. */
  readonly listLastMessageAt: (
    channelIds: ReadonlyArray<ChannelId>,
  ) => Effect.Effect<ReadonlyArray<ChannelLastMessage>>
  readonly countPins: (channelId: ChannelId) => Effect.Effect<number>
  readonly findMessage: (messageId: MessageId) => Effect.Effect<MessageRow | undefined>
  /** Messages matching `filter`, ordered by id, at most `limit`. */
  readonly listMessages: (
    filter: MessageFilter,
    order: "asc" | "desc",
    limit: number,
  ) => Effect.Effect<ReadonlyArray<MessageRecord>>
  /** Reaction counts per message and emoji; `mine` when `viewerId` reacted. */
  readonly listReactions: (
    messageIds: ReadonlyArray<MessageId>,
    viewerId: UserId,
  ) => Effect.Effect<ReadonlyArray<ReactionCount>>
  /** Which of `messageIds` are pinned. */
  readonly listPinnedAmong: (
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyArray<MessageId>>
  /** Which of `messageIds` `userId` saved. */
  readonly listSavedAmong: (
    userId: UserId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyArray<MessageId>>
  /** Pinned messages of a channel, most recently pinned first. */
  readonly listChannelPins: (channelId: ChannelId) => Effect.Effect<ReadonlyArray<MessageId>>
  /** Messages `userId` saved, most recently saved first. */
  readonly listSavedMessageIds: (userId: UserId) => Effect.Effect<ReadonlyArray<MessageId>>
  readonly findThreadFollower: (
    rootId: MessageId,
    userId: UserId,
  ) => Effect.Effect<{ readonly lastReadId: MessageId | null } | undefined>
  readonly listFollowedThreads: (userId: UserId) => Effect.Effect<ReadonlyArray<FollowedThread>>
  /** Live replies by others after `lastReadId` (all when `null`). */
  readonly countUnreadReplies: (
    rootId: MessageId,
    viewerId: UserId,
    lastReadId: MessageId | null,
  ) => Effect.Effect<number>
}

export class ChatReads extends Context.Service<ChatReads, ChatReadsShape>()(
  "@audit/application/ChatReads",
) {}
