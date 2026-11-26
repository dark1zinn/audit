import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as chat from "@audit/application/chat/commands"
import * as chatQueries from "@audit/application/chat/queries"
import { createProject } from "@audit/application/projects/commands"
import type { ChannelId, ProjectId, UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Exit } from "effect"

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
