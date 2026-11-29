import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as chat from "@audit/application/chat/commands"
import * as chatQueries from "@audit/application/chat/queries"
import * as chatThreadDoc from "@audit/application/chat/thread-doc"
import * as docQueries from "@audit/application/docs/queries"
import * as identity from "@audit/application/identity/commands"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { EventBus } from "@audit/application/shared/event-bus"
import { CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import type { ChannelId, MessageId, ProjectId, UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let mia: Person
let sam: Person
let pool: Person[]

const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

const mentionOf = (id: string, type: string) => ({
  type: "doc" as const,
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "hey " },
        { type: "mention", attrs: { id, type } },
      ],
    },
  ],
})

const notificationCount = async (userId: string, kind: string) => {
  const rows =
    await database.superuser`select count(*)::int as n from notifications where user_id = ${userId} and kind = ${kind}`
  return rows[0]?.n ?? 0
}

const trailCount = async (action: string) => {
  const rows =
    await database.superuser`select count(*)::int as n from trail_events where action = ${action}`
  return rows[0]?.n ?? 0
}

const failureTag = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) => error._tag),
        Option.getOrElse(() => "defect"),
      )
    : "success"

const summaryFor = async (person: Person, channelId: ChannelId) => {
  const list = await runAs(database, person.actor)(chatQueries.sidebar(person.userId))
  const found = list.find((channel) => channel.id === channelId)
  if (found === undefined) throw new Error("channel missing from sidebar")
  return found
}

const newChannel = (name: string, kind: "public" | "private") =>
  runAs(database, owner.actor)(chat.createChannel.execute({ name, kind }))

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  mia = await addPerson(database, owner, "Mia", "member")
  sam = await addPerson(database, owner, "Sam", "member")
  pool = [mia, sam]
  for (const name of ["Ana", "Ben", "Cy", "Dee", "Eli", "Fay"]) {
    pool.push(await addPerson(database, owner, name, "member"))
  }
}, 60_000)

afterAll(() => database.drop())

describe("channels and unread state", () => {
  test("mentions notify the mentioned member and mark-read clears unread", async () => {
    const channel = await newChannel("general", "public")
    await runAs(database, mia.actor)(chat.joinChannel.execute({ channelId: channel.id }))
    const posted = await runAs(
      database,
      owner.actor,
    )(
      chat.postMessage.execute({
        channelId: channel.id,
        body: mentionOf(mia.userId, "user"),
      }),
    )

    const before = await summaryFor(mia, channel.id)
    expect(before.unread).toBe(1)
    expect(before.mentions).toBe(1)
    // The author's own message is never unread for them.
    expect((await summaryFor(owner, channel.id)).unread).toBe(0)

    await runAs(
      database,
      mia.actor,
    )(chat.markRead.execute({ channelId: channel.id, messageId: posted.id }))
    const after = await summaryFor(mia, channel.id)
    expect(after.unread).toBe(0)
    expect(after.mentions).toBe(0)
    expect(after.lastReadMessageId).toBe(posted.id)
  })

  test("a DM pair opens to one channel", async () => {
    const first = await runAs(database, owner.actor)(chat.openDm.execute({ userIds: [mia.userId] }))
    const second = await runAs(
      database,
      owner.actor,
    )(chat.openDm.execute({ userIds: [mia.userId] }))
    expect(first.kind).toBe("dm")
    expect(second.id).toBe(first.id)
  })

  test("two people opening the same DM at once both get the one channel", async () => {
    const pairs = [
      [pool[2]!, pool[3]!],
      [pool[4]!, pool[5]!],
      [pool[6]!, pool[7]!],
      [pool[2]!, pool[5]!],
    ] as const
    for (const [left, right] of pairs) {
      const [a, b] = await Promise.all([
        exitAs(database, left.actor)(chat.openDm.execute({ userIds: [right.userId] })),
        exitAs(database, right.actor)(chat.openDm.execute({ userIds: [left.userId] })),
      ])
      expect([failureTag(a), failureTag(b)]).toEqual(["success", "success"])
      if (Exit.isSuccess(a) && Exit.isSuccess(b)) expect(a.value.id).toBe(b.value.id)
    }
  })

  test("reopening a DM after leaving it tells the other tabs", async () => {
    const dm = await runAs(database, sam.actor)(chat.openDm.execute({ userIds: [pool[3]!.userId] }))
    await runAs(database, sam.actor)(chat.leaveChannel.execute({ channelId: dm.id }))
    const published: Array<DomainEvent> = []
    const reopened = await database.runtime.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus
        const capturing = EventBus.of({
          ...bus,
          publish: (events) => Effect.sync(() => published.push(...events)),
        })
        return yield* chat.openDm
          .execute({ userIds: [pool[3]!.userId] })
          .pipe(Effect.provideService(EventBus, capturing))
      }).pipe(Effect.provideService(CurrentActor, sam.actor)),
    )
    expect(reopened.id).toBe(dm.id)
    expect(
      published.filter((event) => event._tag === "ChannelChanged" && event.channelId === dm.id),
    ).toMatchObject([{ kind: "membership_changed", actorId: sam.userId }])
  })

  test("the channel header shows the viewer only their own notify level", async () => {
    const channel = await newChannel("quiet-room", "public")
    await runAs(database, mia.actor)(chat.joinChannel.execute({ channelId: channel.id }))
    await runAs(
      database,
      mia.actor,
    )(chat.setNotify.execute({ channelId: channel.id, level: "none", mutedUntil: null }))
    const header = await runAs(
      database,
      owner.actor,
    )(chatQueries.channelHeader(channel.id, owner.userId))
    const miaRow = header.members.find((member) => member.userId === mia.userId)
    expect(miaRow).toBeDefined()
    expect(header.members.some((member) => "notifyLevel" in member)).toBe(false)
    const own = await runAs(database, mia.actor)(chatQueries.channelHeader(channel.id, mia.userId))
    expect(own.channel.notifyLevel).toBe("none")
  })

  test("public channel names and project keys never collide", async () => {
    // A restricted project's key does not block a public channel name, so it never leaks.
    await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "HUSH", name: "Hush", visibility: "restricted" }))
    const created = await exitAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "hush", kind: "public" }))
    expect(failureTag(created)).toBe("success")
    const other = await runAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "hush-two", kind: "public" }))
    const renamed = await exitAs(
      database,
      mia.actor,
    )(chat.updateChannel.execute({ channelId: other.id, name: "hush" }))
    expect(failureTag(renamed)).toBe("Conflict")
    await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "HUSHB", name: "Hush B", visibility: "restricted" }))
    const renamedToKey = await exitAs(
      database,
      mia.actor,
    )(chat.updateChannel.execute({ channelId: other.id, name: "hushb" }))
    expect(failureTag(renamedToKey)).toBe("success")
    // A public channel's name does not block a new project's key.
    await newChannel("loud", "public")
    const project = await exitAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "LOUD", name: "Loud" }))
    expect(failureTag(project)).toBe("success")
  })

  test("group DM allows 8 people including self and rejects more", async () => {
    const eight = pool.slice(0, 7).map((person) => person.userId)
    const group = await runAs(database, owner.actor)(chat.openDm.execute({ userIds: eight }))
    expect(group.kind).toBe("group_dm")

    const nine = pool.map((person) => person.userId)
    const tooMany = await exitAs(database, owner.actor)(chat.openDm.execute({ userIds: nine }))
    expect(Exit.isFailure(tooMany)).toBe(true)
  })

  test("the person who opens a DM gets no more rights than the other participants", async () => {
    const opener = pool[3]!
    const other = pool[4]!
    const dm = await runAs(database, opener.actor)(chat.openDm.execute({ userIds: [other.userId] }))
    const roles = await database.superuser`select role from channel_members
      where channel_id = ${dm.id} order by role`
    expect(roles.map((row: { role: string }) => row.role)).toEqual(["member", "member"])
    const grants = await database.superuser`select role from access_entries
      where resource_id = ${dm.id} and principal_type = 'user'`
    expect(grants.map((row: { role: string }) => row.role)).toEqual(["commenter", "commenter"])

    const theirs = await runAs(
      database,
      other.actor,
    )(chat.postMessage.execute({ channelId: dm.id, body: paragraph("mine to keep") }))
    const deleted = await exitAs(
      database,
      opener.actor,
    )(chat.deleteMessage.execute({ messageId: theirs.id as MessageId }))
    expect(failureTag(deleted)).toBe("Forbidden")
    const archived = await exitAs(
      database,
      opener.actor,
    )(chat.archiveChannel.execute({ channelId: dm.id }))
    expect(failureTag(archived)).not.toBe("success")
    const own = await exitAs(
      database,
      other.actor,
    )(chat.deleteMessage.execute({ messageId: theirs.id as MessageId }))
    expect(failureTag(own)).toBe("success")
  })

  test("a DM notifies the other participants of every message by default", async () => {
    const sender = pool[5]!
    const receiver = pool[6]!
    const dm = await runAs(
      database,
      sender.actor,
    )(chat.openDm.execute({ userIds: [receiver.userId] }))
    const before = await notificationCount(receiver.userId, "direct_message")
    await runAs(
      database,
      sender.actor,
    )(chat.postMessage.execute({ channelId: dm.id, body: paragraph("are you there?") }))
    expect(await notificationCount(receiver.userId, "direct_message")).toBe(before + 1)
    expect(await notificationCount(sender.userId, "direct_message")).toBe(0)
  })

  test("a deleted message leaves search and notification previews", async () => {
    const sender = await addPerson(database, owner, "Gus", "member")
    const receiver = await addPerson(database, owner, "Hal", "member")
    const dm = await runAs(
      database,
      sender.actor,
    )(chat.openDm.execute({ userIds: [receiver.userId] }))
    const posted = await runAs(
      database,
      sender.actor,
    )(chat.postMessage.execute({ channelId: dm.id, body: paragraph("wombat password hunter2") }))
    const previews = async () =>
      (
        await database.superuser`select count(*)::int as n from notifications
          where user_id = ${receiver.userId} and payload->>'preview' like '%hunter2%'`
      )[0]?.n ?? 0
    expect(await previews()).toBe(1)

    await runAs(
      database,
      sender.actor,
    )(chat.deleteMessage.execute({ messageId: posted.id as MessageId }))
    const [entity] = await database.superuser`select search_text,
      search @@ plainto_tsquery('simple', 'wombat') as matches from entities where id = ${posted.id}`
    expect(entity?.search_text).toBe("")
    expect(entity?.matches).toBe(false)
    expect(await previews()).toBe(0)
  })

  test("a non-member cannot post in a private channel", async () => {
    const channel = await newChannel("secret", "private")
    const exit = await exitAs(
      database,
      sam.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("hi") }))
    expect(Exit.isFailure(exit)).toBe(true)
  })

  test("@channel works in a channel with 20 or fewer members and notifies the members", async () => {
    const channel = await newChannel("small", "public")
    await runAs(database, mia.actor)(chat.joinChannel.execute({ channelId: channel.id }))
    const beforeMia = await notificationCount(mia.userId, "mention")
    const exit = await exitAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: mentionOf("channel", "channel") }))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect((await notificationCount(mia.userId, "mention")) - beforeMia).toBe(1)
  })

  test("@channel in a channel over 20 members is limited to managers", async () => {
    const channel = await newChannel("crowded", "public")
    const crowd: Person[] = []
    for (let i = 0; i < 20; i++) {
      crowd.push(await addPerson(database, owner, `Crowd ${i}`, "member"))
    }
    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId: channel.id, userIds: crowd.map((p) => p.userId) }))
    const denied = await exitAs(
      database,
      mia.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: mentionOf("here", "here") }))
    expect(Exit.isFailure(denied)).toBe(true)

    const allowed = await exitAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: mentionOf("here", "here") }))
    expect(Exit.isSuccess(allowed)).toBe(true)
  }, 30_000)

  test("a mention notifies only the mentioned person when they can see the channel", async () => {
    const channel = await newChannel("hidden-mention", "private")
    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId: channel.id, userIds: [mia.userId] }))
    const beforeSam = await notificationCount(sam.userId, "mention")
    await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: mentionOf(sam.userId, "user") }))
    expect((await notificationCount(sam.userId, "mention")) - beforeSam).toBe(0)
  })

  test("a team mention notifies its members who can see the channel", async () => {
    const channel = await newChannel("team-mention", "public")
    const teamId = await runAs(
      database,
      owner.actor,
    )(identity.createTeam.execute({ name: "Reviewers", slug: "reviewers-chat" }))
    await runAs(
      database,
      owner.actor,
    )(identity.setTeamMember.execute({ teamId, userId: sam.userId, role: "member" }))
    const before = await notificationCount(sam.userId, "mention")
    await runAs(
      database,
      owner.actor,
    )(
      chat.postMessage.execute({
        channelId: channel.id,
        body: mentionOf(teamId, "team"),
      }),
    )
    expect((await notificationCount(sam.userId, "mention")) - before).toBe(1)
  })

  test("a stale mark-read never moves the read marker backwards", async () => {
    const channel = await newChannel("marks", "public")
    await runAs(database, mia.actor)(chat.joinChannel.execute({ channelId: channel.id }))
    const first = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("one") }))
    const second = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("two") }))
    await runAs(
      database,
      mia.actor,
    )(chat.markRead.execute({ channelId: channel.id, messageId: second.id }))
    await runAs(
      database,
      mia.actor,
    )(chat.markRead.execute({ channelId: channel.id, messageId: first.id }))
    expect((await summaryFor(mia, channel.id)).lastReadMessageId).toBe(second.id)
  })

  test("a guest reads and posts in a public channel only after being added", async () => {
    const guest = await addPerson(database, owner, "Gia Guest", "guest")
    const channel = await newChannel("guest-room", "public")
    const before = await exitAs(
      database,
      guest.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("hi") }))
    expect(Exit.isFailure(before)).toBe(true)

    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId: channel.id, userIds: [guest.userId] }))
    const after = await exitAs(
      database,
      guest.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("hi") }))
    expect(Exit.isSuccess(after)).toBe(true)
  })
})

describe("threads", () => {
  test("a reply bumps the root's reply count and auto-follows the thread for its author", async () => {
    const channel = await newChannel("threads", "public")
    await runAs(database, mia.actor)(chat.joinChannel.execute({ channelId: channel.id }))
    const root = await runAs(
      database,
      mia.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("root") }))
    await runAs(
      database,
      owner.actor,
    )(
      chat.postMessage.execute({
        channelId: channel.id,
        body: paragraph("reply"),
        threadRootId: root.id,
      }),
    )

    const view = await runAs(
      database,
      mia.actor,
    )(chatQueries.threadView(root.id as MessageId, {}, mia.userId as UserId))
    expect(view.root.replyCount).toBe(1)
    expect(view.following).toBe(true)
  })

  test("followers hear about replies unless they set the channel to none or muted it", async () => {
    const channel = await newChannel("thread-pings", "public")
    await runAs(database, mia.actor)(chat.joinChannel.execute({ channelId: channel.id }))
    await runAs(database, sam.actor)(chat.joinChannel.execute({ channelId: channel.id }))
    const root = await runAs(
      database,
      mia.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("thread root") }))
    await runAs(database, sam.actor)(chat.followThread.execute({ messageId: root.id }))
    await runAs(
      database,
      sam.actor,
    )(chat.setNotify.execute({ channelId: channel.id, level: "none", mutedUntil: null }))
    const miaBefore = await notificationCount(mia.userId, "thread_reply")
    const samBefore = await notificationCount(sam.userId, "thread_reply")
    await runAs(
      database,
      owner.actor,
    )(
      chat.postMessage.execute({
        channelId: channel.id,
        body: paragraph("a reply"),
        threadRootId: root.id,
      }),
    )
    expect(await notificationCount(mia.userId, "thread_reply")).toBe(miaBefore + 1)
    expect(await notificationCount(sam.userId, "thread_reply")).toBe(samBefore)
  })

  test("a thread in a private channel is hidden from people outside it", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "threads-private", kind: "private" }))
    const root = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("secret root") }))
    await runAs(
      database,
      owner.actor,
    )(
      chat.postMessage.execute({
        channelId: channel.id,
        body: paragraph("secret reply"),
        threadRootId: root.id,
      }),
    )

    const exit = await exitAs(
      database,
      sam.actor,
    )(chatQueries.threadView(root.id as MessageId, {}, sam.userId as UserId))
    expect(exit._tag).toBe("Failure")
    const followExit = await exitAs(
      database,
      sam.actor,
    )(chat.followThread.execute({ messageId: root.id as MessageId }))
    expect(followExit._tag).toBe("Failure")
  })
})

describe("admin reads of private channels", () => {
  test("an owner reading a private channel they are not in is flagged and trailed each time", async () => {
    const channel = await runAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "mias-private", kind: "private" }))
    await runAs(
      database,
      mia.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("private") }))

    const before = await trailCount("admin.read_private")
    const page = await runAs(
      database,
      owner.actor,
    )(chatQueries.adminMessages(channel.id, {}, owner.userId as UserId))
    expect(page.adminRead).toBe(true)
    expect(page.messages.length).toBe(1)
    expect(await trailCount("admin.read_private")).toBe(before + 1)
  })

  test("an owner cannot read a DM or group DM they are not in through the admin path", async () => {
    const dm = await runAs(database, mia.actor)(chat.openDm.execute({ userIds: [sam.userId] }))
    const group = await runAs(
      database,
      mia.actor,
    )(chat.openDm.execute({ userIds: [sam.userId, pool[2]!.userId] }))
    for (const channel of [dm, group]) {
      await runAs(
        database,
        mia.actor,
      )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("just us") }))
      const before = await trailCount("admin.read_private")
      const messages = await exitAs(
        database,
        owner.actor,
      )(chatQueries.adminMessages(channel.id, {}, owner.userId as UserId))
      expect(failureTag(messages)).toBe("NotFound")
      const header = await exitAs(
        database,
        owner.actor,
      )(chatQueries.adminChannel(channel.id, owner.userId as UserId))
      expect(failureTag(header)).toBe("NotFound")
      expect(await trailCount("admin.read_private")).toBe(before)
    }
  })

  test("the admin listing of a member's channels holds exactly the private channels the admin path opens", async () => {
    const gus = await addPerson(database, owner, "Gwen Listed", "member")
    const own = await runAs(
      database,
      gus.actor,
    )(chat.createChannel.execute({ name: "gus-private", kind: "private" }))
    const archived = await runAs(
      database,
      gus.actor,
    )(chat.createChannel.execute({ name: "gus-archived", kind: "private" }))
    await runAs(database, gus.actor)(chat.archiveChannel.execute({ channelId: archived.id }))
    const invited = await runAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "mia-invites-gus", kind: "private" }))
    await runAs(
      database,
      mia.actor,
    )(chat.addMembers.execute({ channelId: invited.id, userIds: [gus.userId] }))
    const left = await runAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "gus-was-here", kind: "private" }))
    await runAs(
      database,
      mia.actor,
    )(chat.addMembers.execute({ channelId: left.id, userIds: [gus.userId] }))
    await runAs(
      database,
      mia.actor,
    )(chat.removeMember.execute({ channelId: left.id, userIds: [gus.userId] }))
    await runAs(
      database,
      gus.actor,
    )(chat.createChannel.execute({ name: "gus-public", kind: "public" }))
    const dm = await runAs(database, gus.actor)(chat.openDm.execute({ userIds: [sam.userId] }))
    const group = await runAs(
      database,
      gus.actor,
    )(chat.openDm.execute({ userIds: [sam.userId, owner.userId] }))

    const before = await trailCount("admin.private_channels_listed")
    const listed = await runAs(database, owner.actor)(chatQueries.adminMemberChannels(gus.userId))
    expect(listed.map((channel) => channel.id).toSorted()).toEqual(
      [own.id, archived.id, invited.id].toSorted(),
    )
    expect(listed.map((channel) => channel.id)).not.toContain(dm.id)
    expect(listed.map((channel) => channel.id)).not.toContain(group.id)
    expect(await trailCount("admin.private_channels_listed")).toBe(before + 1)

    for (const channel of listed) {
      const header = await runAs(
        database,
        owner.actor,
      )(chatQueries.adminChannel(channel.id, owner.userId as UserId))
      expect(header.channel.id).toBe(channel.id)
      expect(header.adminRead).toBe(true)
    }

    const member = await exitAs(database, mia.actor)(chatQueries.adminMemberChannels(gus.userId))
    expect(failureTag(member)).toBe("Forbidden")
  })
})

describe("turning talk into work", () => {
  test("a message becomes a task with a link back from the message", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "CHT", name: "Chat work" }))
    const boardId = await runAs(database, owner.actor)(defaultBoardId(project.id as ProjectId))
    const channel = await newChannel("work-talk", "public")
    const message = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("Fix the login timeout") }))
    const created = await runAs(
      database,
      owner.actor,
    )(chat.messageToTask.execute({ messageId: message.id, boardId: boardId! }))
    const links = await database.superuser`select count(*)::int as n from "references"
      where source_id = ${message.id} and target_id = ${created.taskId} and kind = 'link'`
    expect(links[0]?.n).toBe(1)
    const [task] = await database.superuser`select title from entities where id = ${created.taskId}`
    expect(task?.title).toBe("Fix the login timeout")
  })

  test("turning a message into a second task keeps the link to the first", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "CHU", name: "Chat work two" }))
    const boardId = await runAs(database, owner.actor)(defaultBoardId(project.id as ProjectId))
    const channel = await newChannel("work-talk-two", "public")
    const message = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("Split this work") }))
    const first = await runAs(
      database,
      owner.actor,
    )(chat.messageToTask.execute({ messageId: message.id, boardId: boardId!, title: "Part one" }))
    const second = await runAs(
      database,
      owner.actor,
    )(chat.messageToTask.execute({ messageId: message.id, boardId: boardId!, title: "Part two" }))
    const links = await database.superuser`select target_id from "references"
      where source_id = ${message.id} and kind = 'link' order by target_id`
    expect(links.map((row: { target_id: string }) => row.target_id)).toEqual(
      [first.taskId, second.taskId].sort(),
    )
  })

  test("a thread from a private channel becomes a doc only its members can open", async () => {
    const outsider = pool[4]!
    const secret = await newChannel("secret-plans", "private")
    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId: secret.id, userIds: [sam.userId] }))
    const root = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: secret.id, body: paragraph("Plans for next quarter") }))
    const created = await runAs(
      database,
      owner.actor,
    )(chatThreadDoc.threadToDoc.execute({ messageId: root.id, projectId: null }))
    const docId = created.docId!
    for (const member of [owner, sam]) {
      const doc = await runAs(database, member.actor)(docQueries.getDoc(docId))
      expect(doc.restricted).toBe(true)
    }
    expect(failureTag(await exitAs(database, outsider.actor)(docQueries.getDoc(docId)))).toBe(
      "NotFound",
    )
  })

  test("a DM or group DM thread never becomes a doc", async () => {
    const dm = await runAs(database, mia.actor)(chat.openDm.execute({ userIds: [pool[5]!.userId] }))
    const group = await runAs(
      database,
      mia.actor,
    )(chat.openDm.execute({ userIds: [sam.userId, pool[3]!.userId] }))
    for (const channel of [dm, group]) {
      const root = await runAs(
        database,
        mia.actor,
      )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("Between us") }))
      const before = await trailCount("doc.create")
      const refused = await exitAs(
        database,
        mia.actor,
      )(chatThreadDoc.threadToDoc.execute({ messageId: root.id, projectId: null }))
      expect(failureTag(refused)).toBe("ValidationError")
      expect(await trailCount("doc.create")).toBe(before)
    }
  })

  test("a thread from a public channel stays an ordinary doc", async () => {
    const channel = await newChannel("open-plans", "public")
    const root = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("Open plans") }))
    const created = await runAs(
      database,
      owner.actor,
    )(chatThreadDoc.threadToDoc.execute({ messageId: root.id, projectId: null }))
    const doc = await runAs(database, pool[4]!.actor)(docQueries.getDoc(created.docId!))
    expect(doc.restricted).toBe(false)
  })
})
