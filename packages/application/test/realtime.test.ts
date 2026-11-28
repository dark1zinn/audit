import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, deleteDoc, renameDoc, setDocRestricted } from "@audit/application/docs/commands"
import { createProject } from "@audit/application/projects/commands"
import { createInvite, updateProfile } from "@audit/application/identity/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { Realtime } from "@audit/application/realtime/realtime"
import * as Command from "@audit/application/command"
import { syncReferences } from "@audit/application/references"
import { createTask, deleteTask } from "@audit/application/tasks/commands"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DomainEvent } from "@audit/domain/events"
import type { BoardId, DocId, EntityId, ProjectId, TaskId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Effect, Fiber, Schema, Stream } from "effect"

let database: TestDatabase
let owner: Person
let member: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
}, 60_000)

afterAll(() => database.drop())

/** Subscribes `actor` to `scopes`; resolves once the subscription is live. */
const subscribe = async (actor: Actor, scopes: ReadonlyArray<string>) => {
  const received: Array<DomainEvent> = []
  const ready = Promise.withResolvers<void>()
  const fiber = database.runtime.runFork(
    Effect.gen(function* () {
      const realtime = yield* Realtime
      yield* realtime.subscribe({ scopes }).pipe(
        Stream.provideService(CurrentActor, actor),
        Stream.runForEach((message) =>
          Effect.sync(() => {
            if (message._tag === "Hello") ready.resolve()
            else if (message._tag === "Event") received.push(message.event)
          }),
        ),
      )
    }).pipe(Effect.provide(Realtime.layer), Effect.scoped),
  )
  await ready.promise
  return {
    received,
    stop: () => database.runtime.runPromise(Fiber.interrupt(fiber)),
  }
}

/** Delivery runs on the realtime fiber, so the test polls for the event it waits on. */
const eventually = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5)
}

const createPage = (title: string) =>
  runAs(
    database,
    owner.actor,
  )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title })).then(
    (doc) => doc.id as DocId,
  )

const kinds = (received: ReadonlyArray<DomainEvent>, entityId: string) =>
  received.flatMap((event) =>
    event.entityId === entityId && "kind" in event ? [`${event._tag}.${event.kind}`] : [],
  )

describe("realtime filtering", () => {
  test("deletions reach the subscribers who could see the entity, and only them", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "LIVE", name: "Live" }))
    const boardId = (await runAs(
      database,
      owner.actor,
    )(defaultBoardId(project.id as ProjectId))) as BoardId
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Gone" }))
    const shared = await createPage("Shared page")
    const secret = await createPage("Secret page")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secret, restricted: true }))
    const sentinel = await createPage("Sentinel page")

    const watcher = await subscribe(member.actor, ["workspace", "project:LIVE"])
    try {
      await runAs(database, owner.actor)(deleteTask.execute({ taskId: task.id as TaskId }))
      await runAs(database, owner.actor)(deleteDoc.execute({ docId: shared }))
      await runAs(database, owner.actor)(deleteDoc.execute({ docId: secret }))
      await runAs(database, owner.actor)(renameDoc.execute({ docId: sentinel, title: "Done" }))
      await eventually(() => kinds(watcher.received, sentinel).length > 0)
    } finally {
      await watcher.stop()
    }

    expect(kinds(watcher.received, sentinel)).toEqual(["DocChanged.renamed"])
    expect(kinds(watcher.received, task.id)).toEqual(["TaskChanged.deleted"])
    expect(kinds(watcher.received, shared)).toEqual(["DocChanged.deleted"])
    // The member never could see the restricted doc, so its deletion does not reveal it.
    expect(kinds(watcher.received, secret)).toEqual([])
  })
})

describe("workspace events", () => {
  test("invite changes reach only those who may manage invites", async () => {
    const guest = await addPerson(database, owner, "Gus", "guest")
    const admin = await subscribe(owner.actor, ["workspace"])
    const others = [
      await subscribe(member.actor, ["workspace"]),
      await subscribe(guest.actor, ["workspace"]),
    ]
    try {
      await runAs(
        database,
        owner.actor,
      )(createInvite.execute({ email: "invitee@example.test", role: "member" }))
      // A later workspace event every subscriber sees: once it arrived, the invite event would have.
      await runAs(database, owner.actor)(updateProfile.execute({ displayName: "Owner again" }))
      await eventually(() =>
        [admin, ...others].every((watcher) =>
          watcher.received.some((event) => event._tag === "ProfileUpdated"),
        ),
      )
    } finally {
      for (const watcher of [admin, ...others]) await watcher.stop()
    }
    const invites = (received: ReadonlyArray<DomainEvent>) =>
      received.filter((event) => event._tag === "InvitesChanged").length
    expect(invites(admin.received)).toBe(1)
    expect(others.map((watcher) => invites(watcher.received))).toEqual([0, 0])
    expect(
      others.every((watcher) => watcher.received.some((event) => event._tag === "ProfileUpdated")),
    ).toBe(true)
  })
})

describe("backlinks", () => {
  test("a reference added or removed refreshes the backlinks of targets the subscriber may read", async () => {
    const source = await createPage("Citing page")
    const cited = await createPage("Cited page")
    const secret = await createPage("Secret cited page")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secret, restricted: true }))
    const link = (targets: ReadonlyArray<DocId>) =>
      Command.make("test.link", {
        input: Schema.Struct({}),
        output: Schema.Void,
        authorize: () => Effect.void,
        run: () =>
          syncReferences(
            source as EntityId,
            "link",
            targets.map((targetId) => ({ targetId: targetId as EntityId })),
          ).pipe(Effect.asVoid),
      })
    const watcher = await subscribe(member.actor, [
      "workspace",
      `entity:${cited}`,
      `entity:${secret}`,
    ])
    try {
      await runAs(database, owner.actor)(link([cited, secret]).execute({}))
      await runAs(database, owner.actor)(link([]).execute({}))
      // A later event the member sees: once it arrived, every backlink event before it had.
      await runAs(database, owner.actor)(renameDoc.execute({ docId: source, title: "Cited again" }))
      await eventually(() => kinds(watcher.received, source).includes("DocChanged.renamed"))
    } finally {
      await watcher.stop()
    }
    const refreshed = watcher.received
      .filter((event) => event._tag === "BacklinksChanged")
      .map((event) => event.entityId)
    // Added, then removed; the restricted target's changes never reach the member.
    expect(refreshed).toEqual([cited, cited])
  })
})
