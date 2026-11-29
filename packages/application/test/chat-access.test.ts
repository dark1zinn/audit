import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as chat from "@audit/application/chat/commands"
import * as chatQueries from "@audit/application/chat/queries"
import { createProject } from "@audit/application/projects/commands"
import type { ChannelId, MessageId, ProjectId, UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let mia: Person

const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

const userGrants = async (channelId: string, userId: string) => {
  const rows =
    await database.superuser`select count(*)::int as n from access_entries where resource_id = ${channelId} and principal_type = 'user' and principal_id = ${userId}`
  return rows[0]?.n ?? 0
}

const projectChannelId = async (projectId: string) => {
  const rows = await database.superuser`select id from channels where project_id = ${projectId}`
  return rows[0]?.id as ChannelId
}

/** The typed failure of an exit, reduced to what a client sees of a NotFound. */
const failure = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success"
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as
    | { readonly _tag: string; readonly entity?: string; readonly id?: string }
    | undefined
  return { tag: error?._tag, entity: error?.entity, id: error?.id }
}

const notFound = (id: string) => ({ tag: "NotFound", entity: "message", id })

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  mia = await addPerson(database, owner, "Mia", "member")
}, 60_000)

afterAll(() => database.drop())

describe("channel membership removal", () => {
  test("a guest removed from a public channel loses access to it", async () => {
    const guest = await addPerson(database, owner, "Gus Guest", "guest")
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "guest-removal", kind: "public" }))
    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId: channel.id, userIds: [guest.userId] }))
    await runAs(
      database,
      owner.actor,
    )(chat.removeMember.execute({ channelId: channel.id, userIds: [guest.userId] }))

    expect(await userGrants(channel.id, guest.userId)).toBe(0)
    const page = await exitAs(
      database,
      guest.actor,
    )(chatQueries.messagePage(channel.id, {}, guest.userId as UserId))
    expect(Exit.isFailure(page)).toBe(true)
    const posted = await exitAs(
      database,
      guest.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("still here?") }))
    expect(Exit.isFailure(posted)).toBe(true)
    const browse = await runAs(database, guest.actor)(chatQueries.browse(guest.userId as UserId))
    expect(browse.some((c) => c.id === channel.id)).toBe(false)
  })

  test("a guest who leaves a public channel loses access to it", async () => {
    const guest = await addPerson(database, owner, "Gwen Guest", "guest")
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "guest-leave", kind: "public" }))
    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId: channel.id, userIds: [guest.userId] }))
    await runAs(database, guest.actor)(chat.leaveChannel.execute({ channelId: channel.id }))

    expect(await userGrants(channel.id, guest.userId)).toBe(0)
    const page = await exitAs(
      database,
      guest.actor,
    )(chatQueries.messagePage(channel.id, {}, guest.userId as UserId))
    expect(Exit.isFailure(page)).toBe(true)
  })

  test("a member removed from a restricted project's channel loses access to it", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "HUSH", name: "Hush", visibility: "restricted" }))
    const channelId = await projectChannelId(project.id as ProjectId)
    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId, userIds: [mia.userId] }))
    await runAs(
      database,
      owner.actor,
    )(chat.removeMember.execute({ channelId, userIds: [mia.userId] }))

    expect(await userGrants(channelId, mia.userId)).toBe(0)
    const page = await exitAs(
      database,
      mia.actor,
    )(chatQueries.messagePage(channelId, {}, mia.userId as UserId))
    expect(Exit.isFailure(page)).toBe(true)
    const joined = await exitAs(database, mia.actor)(chat.joinChannel.execute({ channelId }))
    expect(Exit.isFailure(joined)).toBe(true)
  })
})

describe("channel names", () => {
  test("a hidden private channel's name never clashes with someone else's channel or project", async () => {
    await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "hushed", kind: "private" }))

    const asPublic = await exitAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "hushed", kind: "public" }))
    expect(Exit.isSuccess(asPublic)).toBe(true)
    const asPrivate = await exitAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "hushed", kind: "private" }))
    expect(Exit.isSuccess(asPrivate)).toBe(true)

    const mine = await runAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "mia-notes", kind: "private" }))
    await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "quiet", kind: "private" }))
    const renamed = await exitAs(
      database,
      mia.actor,
    )(chat.updateChannel.execute({ channelId: mine.id, name: "quiet" }))
    expect(Exit.isSuccess(renamed)).toBe(true)

    await runAs(database, owner.actor)(chat.createChannel.execute({ name: "zqx", kind: "private" }))
    const project = await exitAs(
      database,
      mia.actor,
    )(createProject.execute({ key: "ZQX", name: "Zqx" }))
    expect(Exit.isSuccess(project)).toBe(true)
  })

  test("public channel names stay unique", async () => {
    await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "town-square", kind: "public" }))
    const clash = await exitAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "town-square", kind: "public" }))
    expect(Exit.isFailure(clash)).toBe(true)
  })
})

describe("hidden messages answer like missing ones", () => {
  test("edit, thread view, mark-read and replies treat a hidden message as missing", async () => {
    const secret = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "secret-room", kind: "private" }))
    const hidden = await runAs(
      database,
      owner.actor,
    )(chat.postMessage.execute({ channelId: secret.id, body: paragraph("hidden") }))
    const hiddenId = hidden.id as MessageId
    const missingId = Bun.randomUUIDv7() as MessageId
    const open = await runAs(
      database,
      mia.actor,
    )(chat.createChannel.execute({ name: "open-room", kind: "public" }))
    const asMia = exitAs(database, mia.actor)

    for (const id of [hiddenId, missingId]) {
      expect(
        failure(await asMia(chat.editMessage.execute({ messageId: id, body: paragraph("x") }))),
      ).toEqual(notFound(id))
      expect(failure(await asMia(chatQueries.threadView(id, {}, mia.userId as UserId)))).toEqual(
        notFound(id),
      )
      expect(
        failure(await asMia(chat.markRead.execute({ channelId: open.id, messageId: id }))),
      ).toEqual(notFound(id))
      expect(
        failure(
          await asMia(
            chat.postMessage.execute({
              channelId: open.id,
              body: paragraph("reply"),
              threadRootId: id,
            }),
          ),
        ),
      ).toEqual(notFound(id))
    }
  })
})

const membershipTrail = async (channelId: string, userId: string, action: string) => {
  const rows =
    await database.superuser`select count(*)::int as n from trail_events where entity_id = ${channelId} and actor_id = ${userId} and action = ${action}`
  return rows[0]?.n ?? 0
}

describe("membership trail", () => {
  test("joining a public channel by posting in it is recorded", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "drop-in", kind: "public" }))
    await runAs(
      database,
      mia.actor,
    )(chat.postMessage.execute({ channelId: channel.id, body: paragraph("hello") }))
    expect(await membershipTrail(channel.id, mia.userId, "channel.joined")).toBe(1)
  })

  test("rejoining a DM one left is recorded", async () => {
    const dm = await runAs(database, owner.actor)(chat.openDm.execute({ userIds: [mia.userId] }))
    await runAs(database, mia.actor)(chat.leaveChannel.execute({ channelId: dm.id }))
    await runAs(database, mia.actor)(chat.openDm.execute({ userIds: [owner.userId] }))
    expect(await membershipTrail(dm.id, mia.userId, "dm.rejoined")).toBe(1)
  })
})
