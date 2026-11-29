import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as chat from "@audit/application/chat/commands"
import { purgeExpiredMessages, purgeMessages } from "@audit/application/chat/retention"
import { EventBus } from "@audit/application/shared/event-bus"
import type { ChannelId, MessageId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { Effect, Fiber, Stream } from "effect"

let database: TestDatabase
let owner: Person

const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

const exists = async (id: string) => {
  const rows = await database.superuser`select id from messages where id = ${id}`
  return rows.length === 1
}

const deletedAt = async (id: string) => {
  const rows = await database.superuser`select deleted_at from messages where id = ${id}`
  return rows[0]?.deleted_at ?? null
}

/** Moves a message's creation time back so the retention window applies to it. */
const backdate = async (id: string, days: number) => {
  await database.superuser`update entities set created_at = now() - make_interval(days => ${days}) where id = ${id}`
}

const trailCount = async (action: string) => {
  const rows =
    await database.superuser`select count(*)::int as n from trail_events where action = ${action}`
  return rows[0]?.n ?? 0
}

const setRetention = async (days: number | null) => {
  await database.superuser`update workspace set settings = jsonb_set(settings, '{messageRetentionDays}', coalesce(to_jsonb(${days}::int), 'null'::jsonb))`
}

const postIn = (channelId: string) => (text: string, threadRootId?: MessageId) =>
  runAs(
    database,
    owner.actor,
  )(
    chat.postMessage.execute({
      channelId: channelId as ChannelId,
      body: paragraph(text),
      ...(threadRootId === undefined ? {} : { threadRootId }),
    }),
  )

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
}, 60_000)

afterAll(() => database.drop())

describe("message retention", () => {
  test("does nothing while the workspace keeps messages forever", async () => {
    await setRetention(null)
    const result = await runAs(database, system)(purgeMessages.execute({}))
    expect(result.purged).toBe(0)
  })

  test("purges old unpinned messages, tombstones old roots with replies, and keeps pins and recent ones", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "retained", kind: "public" }))
    const post = (text: string, threadRootId?: MessageId) =>
      runAs(
        database,
        owner.actor,
      )(
        chat.postMessage.execute({
          channelId: channel.id as ChannelId,
          body: paragraph(text),
          ...(threadRootId === undefined ? {} : { threadRootId }),
        }),
      )

    const old = await post("old and gone")
    const pinned = await post("old but pinned")
    const root = await post("old root")
    const reply = await post("recent reply", root.id as MessageId)
    const recent = await post("recent")
    for (const message of [old, pinned, root]) await backdate(message.id, 90)

    await runAs(
      database,
      owner.actor,
    )(chat.pinMessage.execute({ messageId: pinned.id as MessageId }))

    const trailBefore = await trailCount("message.purged")
    await setRetention(30)
    const result = await runAs(database, system)(purgeMessages.execute({}))

    expect(result.purged).toBe(2)
    expect(await exists(old.id)).toBe(false)
    expect(await exists(pinned.id)).toBe(true)
    expect(await exists(recent.id)).toBe(true)
    expect(await exists(reply.id)).toBe(true)
    expect(await exists(root.id)).toBe(true)
    expect(await deletedAt(root.id)).not.toBeNull()
    expect(await trailCount("message.purged")).toBe(trailBefore + 1)
  })

  test("purged and tombstoned text leaves search and notification previews", async () => {
    const mia = await addPerson(database, owner, "Mia", "member")
    const dm = await runAs(database, owner.actor)(chat.openDm.execute({ userIds: [mia.userId] }))
    const post = (person: Person, text: string, threadRootId?: MessageId) =>
      runAs(
        database,
        person.actor,
      )(
        chat.postMessage.execute({
          channelId: dm.id as ChannelId,
          body: paragraph(text),
          ...(threadRootId === undefined ? {} : { threadRootId }),
        }),
      )
    const root = await post(mia, "zanzibar secret root")
    await post(owner, "recent answer", root.id as MessageId)
    const lone = await post(mia, "quokka secret lone")
    for (const message of [root, lone]) await backdate(message.id, 90)
    const previews = async () =>
      (
        await database.superuser`select count(*)::int as n from notifications
          where payload->>'preview' like '%secret%'`
      )[0]?.n ?? 0
    expect(await previews()).toBeGreaterThan(0)

    await setRetention(30)
    await runAs(database, system)(purgeMessages.execute({}))

    expect(await deletedAt(root.id)).not.toBeNull()
    expect(await exists(lone.id)).toBe(false)
    const [entity] =
      await database.superuser`select search_text from entities where id = ${root.id}`
    expect(entity?.search_text).toBe("")
    expect(await previews()).toBe(0)
  })

  test("a tombstone that keeps its replies is not purged again on the next run", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "purged-once", kind: "public" }))
    const post = postIn(channel.id)
    const root = await post("old root with a recent reply")
    await post("recent reply", root.id as MessageId)
    await backdate(root.id, 90)
    await setRetention(30)
    await runAs(database, system)(purgeExpiredMessages())
    const tombstonedAt = await deletedAt(root.id)
    expect(tombstonedAt).not.toBeNull()
    const trailBefore = await trailCount("message.purged")

    const again = await runAs(database, system)(purgeMessages.execute({}))

    expect(again.purged).toBe(0)
    expect(await deletedAt(root.id)).toEqual(tombstonedAt)
    expect(await trailCount("message.purged")).toBe(trailBefore)
  })

  test("each purged message emits a purged event naming the entity indexed for it", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "purge-events", kind: "public" }))
    const post = postIn(channel.id)
    const root = await post("recent root")
    const reply = await post("old reply", root.id as MessageId)
    const lone = await post("old lone message")
    for (const message of [reply, lone]) await backdate(message.id, 90)
    await setRetention(30)

    const events = await runAs(
      database,
      system,
    )(
      Effect.scoped(
        Effect.gen(function* () {
          const bus = yield* EventBus
          const stream = yield* bus.subscribe
          const collected = yield* Effect.forkScoped(
            stream.pipe(
              Stream.filter(
                (event) =>
                  event._tag === "MessageChanged" &&
                  event.kind === "purged" &&
                  event.channelId === channel.id,
              ),
              Stream.take(2),
              Stream.runCollect,
            ),
          )
          yield* purgeExpiredMessages()
          return yield* Fiber.join(collected)
        }),
      ),
    )

    const seen = Array.from(events).map((event) =>
      event._tag === "MessageChanged" ? [event.messageId, event.entityId] : [],
    )
    expect(seen).toContainEqual([reply.id, root.id])
    expect(seen).toContainEqual([lone.id, lone.id])
  })

  test("a backlog larger than a batch is purged batch by batch, past pinned messages", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(chat.createChannel.execute({ name: "backlog", kind: "public" }))
    const post = postIn(channel.id)
    const pinned = [await post("pinned one"), await post("pinned two"), await post("pinned three")]
    for (const message of pinned) {
      await runAs(
        database,
        owner.actor,
      )(chat.pinMessage.execute({ messageId: message.id as MessageId }))
    }
    const doomed = []
    for (let i = 0; i < 5; i += 1) doomed.push(await post(`backlog ${i}`))
    for (const message of [...pinned, ...doomed]) await backdate(message.id, 90)
    await setRetention(30)

    const first = await runAs(database, system)(purgeMessages.execute({ limit: 2 }))
    expect(first).toEqual({ purged: 2, more: true })

    await runAs(database, system)(purgeExpiredMessages(2))
    for (const message of doomed) expect(await exists(message.id)).toBe(false)
    for (const message of pinned) expect(await exists(message.id)).toBe(true)
  })
})
