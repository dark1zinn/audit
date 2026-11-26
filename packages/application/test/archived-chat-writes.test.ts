import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as chat from "@audit/application/chat/commands"
import { archiveProject, createProject } from "@audit/application/projects/commands"
import type { CurrentActor } from "@audit/domain/actor"
import type { ChannelId, MessageId, ProjectId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, type Effect, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let mia: Person

const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

const failureTag = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) => error._tag),
        Option.getOrElse(() => "defect"),
      )
    : "success"

/** Every content write on a message or channel, as the owner. */
const writes = (
  channelId: ChannelId,
  messageId: MessageId,
  pinnedId: MessageId,
): Record<
  string,
  Effect.Effect<unknown, { readonly _tag: string }, TestServices | CurrentActor>
> => ({
  edit: chat.editMessage.execute({ messageId, body: paragraph("late edit") }),
  react: chat.addReaction.execute({ messageId, emoji: "👍" }),
  unreact: chat.removeReaction.execute({ messageId, emoji: "🎉" }),
  pin: chat.pinMessage.execute({ messageId }),
  unpin: chat.unpinMessage.execute({ messageId: pinnedId }),
  delete: chat.deleteMessage.execute({ messageId }),
  update: chat.updateChannel.execute({ channelId, topic: "late topic" }),
  addMembers: chat.addMembers.execute({ channelId, userIds: [mia.userId] }),
  removeMember: chat.removeMember.execute({ channelId, userIds: [mia.userId] }),
})

const seed = async (channelId: ChannelId) => {
  const message = await runAs(
    database,
    owner.actor,
  )(chat.postMessage.execute({ channelId, body: paragraph("before") }))
  const pinned = await runAs(
    database,
    owner.actor,
  )(chat.postMessage.execute({ channelId, body: paragraph("pinned") }))
  await runAs(database, owner.actor)(chat.pinMessage.execute({ messageId: pinned.id }))
  await runAs(
    database,
    owner.actor,
  )(chat.addReaction.execute({ messageId: message.id, emoji: "🎉" }))
  return { messageId: message.id as MessageId, pinnedId: pinned.id as MessageId }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  mia = await addPerson(database, owner, "Mia", "member")
}, 60_000)

afterAll(() => database.drop())

describe("archived projects and channels reject chat writes", () => {
  test("no chat write goes through in an archived project's channel", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "ICED", name: "Iced" }))
    const rows = await database.superuser`select id from channels where project_id = ${project.id}`
    const channelId = rows[0]?.id as ChannelId
    const { messageId, pinnedId } = await seed(channelId)
    await runAs(
      database,
      owner.actor,
    )(chat.addMembers.execute({ channelId, userIds: [mia.userId] }))
    await runAs(
      database,
      owner.actor,
    )(archiveProject.execute({ projectId: project.id as ProjectId }))

    for (const [name, write] of Object.entries(writes(channelId, messageId, pinnedId))) {
      const exit = await exitAs(database, owner.actor)(write)
      expect({ name, tag: failureTag(exit) }).toEqual({ name, tag: "Forbidden" })
    }
  })

  test("no message write goes through in an archived channel", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "frozen-talk", kind: "public" }))
    const { messageId, pinnedId } = await seed(channel.id)
    await runAs(database, owner.actor)(chat.archiveChannel.execute({ channelId: channel.id }))

    const all = writes(channel.id, messageId, pinnedId)
    for (const name of ["edit", "react", "unreact", "pin", "unpin", "delete"]) {
      const write = all[name]
      if (write === undefined) throw new Error(`no write named ${name}`)
      const exit = await exitAs(database, owner.actor)(write)
      expect({ name, tag: failureTag(exit) }).toEqual({ name, tag: "ValidationError" })
    }
  })
})
