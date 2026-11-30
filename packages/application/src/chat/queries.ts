/**
 * Chat reads: sidebar, browse, channel header, message pages, pins, threads, saved messages and the
 * admin private-read path. Normal reads are filtered by visibility; every admin read is recorded in
 * the trail as `admin.read_private`.
 */
import { CurrentActor } from "@audit/domain/actor"
import type {
  AdminChannelListing,
  ChannelSummary,
  ChannelHeader,
  Message,
  MessagePage,
  MessagePageQuery,
  ThreadSummary,
  ThreadView,
} from "@audit/domain/chat/schema"
import { Forbidden, NotFound } from "@audit/domain/errors"
import type { ChannelId, EntityId, MessageId, UserId } from "@audit/domain/ids"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { writeTrail } from "../trail.ts"
import {
  ChatReads,
  type ChannelRow,
  type MessageFilter,
  type MessageRecord,
  type MessageRow,
} from "./ports.ts"

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const EMPTY_BODY = { type: "doc", content: [] }

const entityOf = (id: string): EntityId => id as EntityId

export const channelRow = (channelId: ChannelId): Effect.Effect<ChannelRow, NotFound, ChatReads> =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const [row] = yield* reads.listChannels([channelId])
    if (row === undefined) return yield* new NotFound({ entity: "channel", id: channelId })
    return row
  })

export const memberRow = (channelId: ChannelId, userId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const [member] = yield* reads.listMemberships(userId, [channelId])
    return member
  })

export const messageRow = (messageId: MessageId): Effect.Effect<MessageRow, NotFound, ChatReads> =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const row = yield* reads.findMessage(messageId)
    if (row === undefined) return yield* new NotFound({ entity: "message", id: messageId })
    return row
  })

/**
 * A message the actor can read. A hidden message answers the same NotFound as a missing one, so
 * its existence does not leak.
 */
export const visibleMessageRow = (messageId: MessageId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    if (!(yield* authz.can("message.read", entityOf(messageId)))) {
      return yield* new NotFound({ entity: "message", id: messageId })
    }
    return yield* messageRow(messageId)
  })

/**
 * Sidebar rows of these channels for `viewerId`, in the order given; six queries whatever their
 * number. An unknown channel fails with NotFound.
 */
export const channelSummaries = (channelIds: ReadonlyArray<ChannelId>, viewerId: UserId) =>
  Effect.gen(function* () {
    if (channelIds.length === 0) return []
    const reads = yield* ChatReads
    const rows = new Map((yield* reads.listChannels(channelIds)).map((row) => [row.id, row]))
    const members = new Map(
      (yield* reads.listMemberships(viewerId, channelIds)).map((row) => [row.channelId, row]),
    )
    const direct = channelIds.filter((id) => {
      const kind = rows.get(id)?.kind
      return kind === "dm" || kind === "group_dm"
    })
    const people = Map.groupBy(
      direct.length === 0 ? [] : yield* reads.listOtherMembers(direct, viewerId),
      (person) => person.channelId,
    )
    const joined = channelIds.filter((id) => members.has(id))
    const counts = new Map(
      (joined.length === 0 ? [] : yield* reads.countUnread(viewerId, joined)).map((row) => [
        row.channelId,
        row,
      ]),
    )
    const lastMessageAt = new Map(
      (yield* reads.listLastMessageAt(channelIds)).map((row) => [row.channelId, row.at]),
    )
    return yield* Effect.forEach(channelIds, (channelId) => {
      const row = rows.get(channelId)
      if (row === undefined) return Effect.fail(new NotFound({ entity: "channel", id: channelId }))
      const member = members.get(channelId)
      const summary: ChannelSummary = {
        id: channelId,
        kind: row.kind,
        name: row.name,
        topic: row.topic,
        projectId: row.projectId,
        people: (people.get(channelId) ?? []).map((person) => ({
          id: person.id,
          name: person.name,
        })),
        archivedAt: row.archivedAt,
        isMember: member !== undefined,
        notifyLevel: member?.notifyLevel ?? null,
        mutedUntil: member?.mutedUntil ?? null,
        lastReadMessageId: member?.lastReadMessageId ?? null,
        unread: counts.get(channelId)?.unread ?? 0,
        mentions: counts.get(channelId)?.mentions ?? 0,
        lastMessageAt: lastMessageAt.get(channelId) ?? null,
        version: row.version,
      }
      return Effect.succeed(summary)
    })
  })

export const channelSummary = (channelId: ChannelId, viewerId: UserId) =>
  channelSummaries([channelId], viewerId).pipe(Effect.map((summaries) => summaries[0]!))

/** Channels the viewer belongs to (archived included, so the UI can show them). */
export const sidebar = (viewerId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const channelIds = yield* reads.listMemberChannelIds(yield* CurrentActor, viewerId)
    return yield* channelSummaries(channelIds, viewerId)
  })

/** Public channels the viewer can see but may not be a member of yet. */
export const browse = (viewerId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const channelIds = yield* reads.listPublicChannelIds(yield* CurrentActor)
    return yield* channelSummaries(channelIds, viewerId)
  })

const headerOf = (channelId: ChannelId, viewerId: UserId, adminRead: boolean) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const members = yield* reads.listMembers(channelId)
    const mine = yield* memberRow(channelId, viewerId)
    const pinCount = yield* reads.countPins(channelId)
    const header: ChannelHeader = {
      channel: yield* channelSummary(channelId, viewerId),
      members: members.map((m) => ({ userId: m.userId, name: m.name, role: m.role })),
      myRole: mine?.role ?? null,
      pinCount,
      adminRead,
    }
    return header
  })

/** Channel header for a member or someone who can read the channel. */
export const channelHeader = (channelId: ChannelId, viewerId: UserId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("channel.read", entityOf(channelId))
    return yield* headerOf(channelId, viewerId, false)
  })

const decorate = (rows: ReadonlyArray<MessageRecord>, viewerId: UserId) =>
  Effect.gen(function* () {
    if (rows.length === 0) return [] as Message[]
    const reads = yield* ChatReads
    const ids = rows.map((r) => r.id)
    const reactionRows = yield* reads.listReactions(ids, viewerId)
    const pinned = new Set(yield* reads.listPinnedAmong(ids))
    const saved = new Set(yield* reads.listSavedAmong(viewerId, ids))
    const reactionsBy = new Map<string, { emoji: string; count: number; mine: boolean }[]>()
    for (const r of reactionRows) {
      const list = reactionsBy.get(r.messageId) ?? []
      list.push({ emoji: r.emoji, count: r.count, mine: r.mine })
      reactionsBy.set(r.messageId, list)
    }
    return rows.map((r): Message => ({
      id: r.id,
      channelId: r.channelId,
      threadRootId: r.threadRootId,
      author: { id: r.authorId, name: r.authorName },
      body: (r.deletedAt === null ? r.body : EMPTY_BODY) as Message["body"],
      bodyText: r.deletedAt === null ? r.bodyText : "",
      editedAt: r.editedAt,
      deletedAt: r.deletedAt,
      replyCount: r.replyCount,
      lastReplyAt: r.lastReplyAt,
      reactions: reactionsBy.get(r.id) ?? [],
      pinned: pinned.has(r.id),
      saved: saved.has(r.id),
      createdAt: r.createdAt,
      version: r.version,
    }))
  })

const loadMessages = (
  filter: MessageFilter,
  order: "asc" | "desc",
  limit: number,
  viewerId: UserId,
) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const rows = yield* reads.listMessages(filter, order, limit)
    return yield* decorate(rows, viewerId)
  })

/** One page of messages under `base`, cursored by `before` / `after` (both exclusive). */
const pageOf = (
  base: MessageFilter,
  query: MessagePageQuery,
  viewerId: UserId,
  adminRead: boolean,
) =>
  Effect.gen(function* () {
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
    if (query.before !== undefined) {
      const older = yield* loadMessages(
        { ...base, before: query.before },
        "desc",
        limit + 1,
        viewerId,
      )
      const page: MessagePage = {
        messages: older.slice(0, limit).reverse(),
        hasOlder: older.length > limit,
        hasNewer: true,
        adminRead,
      }
      return page
    }
    if (query.after !== undefined) {
      const newer = yield* loadMessages({ ...base, after: query.after }, "asc", limit + 1, viewerId)
      const page: MessagePage = {
        messages: newer.slice(0, limit),
        hasOlder: true,
        hasNewer: newer.length > limit,
        adminRead,
      }
      return page
    }
    const latest = yield* loadMessages(base, "desc", limit + 1, viewerId)
    const page: MessagePage = {
      messages: latest.slice(0, limit).reverse(),
      hasOlder: latest.length > limit,
      hasNewer: false,
      adminRead,
    }
    return page
  })

/** Top-level messages of a channel. Thread replies live in the thread view. */
const channelPage = (
  channelId: ChannelId,
  query: MessagePageQuery,
  viewerId: UserId,
  adminRead: boolean,
) => pageOf({ channelId, topLevelOnly: true }, query, viewerId, adminRead)

export const messagePage = (channelId: ChannelId, query: MessagePageQuery, viewerId: UserId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("channel.read", entityOf(channelId))
    return yield* channelPage(channelId, query, viewerId, false)
  })

export const loadMessage = (messageId: MessageId, viewerId: UserId) =>
  Effect.gen(function* () {
    const [message] = yield* loadMessages({ id: messageId }, "desc", 1, viewerId)
    if (message === undefined) return yield* new NotFound({ entity: "message", id: messageId })
    return message
  })

export const pinnedMessages = (channelId: ChannelId, viewerId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const authz = yield* Authz
    yield* authz.requireOn("channel.read", entityOf(channelId))
    const ids = yield* reads.listChannelPins(channelId)
    const found = yield* loadMessages({ ids }, "desc", ids.length, viewerId)
    const order = new Map(ids.map((id, index) => [id, index]))
    return [...found].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  })

export const saved = (viewerId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const actor = yield* CurrentActor
    const ids = yield* reads.listSavedMessageIds(viewerId)
    if (ids.length === 0) return [] as Message[]
    const found = yield* loadMessages({ ids, visibleTo: actor }, "desc", ids.length, viewerId)
    const order = new Map(ids.map((id, index) => [id, index]))
    return [...found].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  })

/** The root of the thread a message belongs to; a root is its own thread. */
export const threadRootOf = (messageId: MessageId) =>
  Effect.gen(function* () {
    const row = yield* messageRow(messageId)
    return row.threadRootId ?? row.id
  })

export const threadView = (rootId: MessageId, query: MessagePageQuery, viewerId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const authz = yield* Authz
    const rootRow = yield* visibleMessageRow(rootId)
    yield* authz.requireOn("channel.read", entityOf(rootRow.channelId))
    const [root] = yield* loadMessages({ id: rootId }, "desc", 1, viewerId)
    if (root === undefined) return yield* new NotFound({ entity: "message", id: rootId })
    const replies = yield* pageOf({ threadRootId: rootId }, query, viewerId, false)
    const follower = yield* reads.findThreadFollower(rootId, viewerId)
    const view: ThreadView = {
      root,
      replies,
      following: follower !== undefined,
      lastReadId: follower?.lastReadId ?? null,
    }
    return view
  })

/** Threads the viewer follows, most recent reply first. */
export const threads = (viewerId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* ChatReads
    const authz = yield* Authz
    const followed = yield* reads.listFollowedThreads(viewerId)
    const summaries: ThreadSummary[] = []
    for (const follow of followed) {
      const rootId = follow.rootId
      const root = yield* messageRow(rootId)
      const channel = yield* channelRow(root.channelId)
      if (!(yield* authz.can("channel.read", entityOf(channel.id)))) continue
      const unread = yield* reads.countUnreadReplies(rootId, viewerId, follow.lastReadId)
      const [rootMessage] = yield* loadMessages({ id: rootId }, "desc", 1, viewerId)
      if (rootMessage === undefined) continue
      summaries.push({
        root: rootMessage,
        channelName: channel.name,
        unreadReplies: unread,
        lastReplyAt: rootMessage.lastReplyAt,
      })
    }
    return summaries.sort(
      (a, b) => (b.lastReplyAt?.getTime() ?? 0) - (a.lastReplyAt?.getTime() ?? 0),
    )
  })

/**
 * Admin path: owners and admins read a private channel they are not in. Always recorded.
 * DMs and group DMs stay private to their participants, so they answer NotFound here.
 */
const adminAccess = (channelId: ChannelId, viewerId: UserId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("private.read")
    const row = yield* channelRow(channelId)
    if (row.kind === "dm" || row.kind === "group_dm") {
      return yield* new NotFound({ entity: "channel", id: channelId })
    }
    if (row.kind === "public") {
      return yield* new Forbidden({
        action: "private.read",
        message: "Public channels are read through the normal channel path",
      })
    }
    const member = yield* memberRow(channelId, viewerId)
    yield* writeTrail({
      action: "admin.read_private",
      entityId: entityOf(channelId),
      entityType: "channel",
      details: { channelId, member: member !== undefined },
    })
    return member === undefined
  })

export const adminChannel = (channelId: ChannelId, viewerId: UserId) =>
  Effect.gen(function* () {
    const adminRead = yield* adminAccess(channelId, viewerId)
    return yield* headerOf(channelId, viewerId, adminRead)
  })

export const adminMessages = (channelId: ChannelId, query: MessagePageQuery, viewerId: UserId) =>
  Effect.gen(function* () {
    const adminRead = yield* adminAccess(channelId, viewerId)
    return yield* channelPage(channelId, query, viewerId, adminRead)
  })

/**
 * The private channels a member belongs to, which is exactly what the admin path can open. DMs and
 * group DMs are never listed. The listing is recorded, as it shows private channel names.
 */
export const adminMemberChannels = (userId: UserId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability("private.read")
    const reads = yield* ChatReads
    yield* writeTrail({
      action: "admin.private_channels_listed",
      entityId: entityOf(userId),
      entityType: "user",
    })
    const channelIds = yield* reads.listChannelIdsOfKind(userId, "private")
    const rows = channelIds.length === 0 ? [] : yield* reads.listChannels(channelIds)
    const listing: ReadonlyArray<AdminChannelListing> = rows
      .map((row) => ({ id: row.id, name: row.name, archivedAt: row.archivedAt }))
      .sort((a, b) => a.name.localeCompare(b.name))
    return listing
  })
