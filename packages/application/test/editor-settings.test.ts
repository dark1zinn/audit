/**
 * Source mode's two switches: the workspace switch (admins only, recorded, announced to open
 * clients) and each person's own opt-in (recorded, visible to nobody else).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { updateEditor, updateRetention } from "@audit/application/admin/commands"
import { updateEditorPrefs, updateWorkspace } from "@audit/application/identity/commands"
import { getMe, getWorkspace, listMembers } from "@audit/application/identity/queries"
import { Realtime } from "@audit/application/realtime/realtime"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Fiber, Stream } from "effect"

let database: TestDatabase
let owner: Person
let admin: Person
let member: Person
let other: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Ada", "admin")
  member = await addPerson(database, owner, "Mia", "member")
  other = await addPerson(database, owner, "Otto", "member")
}, 60_000)

afterAll(() => database.drop())

const trailRows = (action: string) =>
  database.superuser<
    Array<{
      actor_id: string
      entity_id: string | null
      entity_type: string | null
      diff: unknown
      details: unknown
    }>
  >`
    select actor_id, entity_id, entity_type, diff, meta->'details' as details
    from trail_events where action = ${action} order by seq`

const storedEditor = async () => {
  const [row] = await database.superuser`select settings->'editor' as editor from workspace`
  return row.editor
}

/** Subscribes `actor` to `scopes`; resolves once the subscription is live. */
const subscribe = async (actor: Actor, scopes: Array<string> = ["workspace"]) => {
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
  return { received, stop: () => database.runtime.runPromise(Fiber.interrupt(fiber)) }
}

/** Delivery runs on the realtime fiber, so the test polls for the event it waits on. */
const eventually = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5)
}

/** Whether a subscriber received an event of this kind. */
const seen = (watcher: { received: Array<DomainEvent> }, tag: DomainEvent["_tag"]) =>
  watcher.received.some((event) => event._tag === tag)

describe("workspace source-mode switch", () => {
  test("is off by default", async () => {
    for (const person of [owner, member]) {
      const me = await runAs(database, person.actor)(getMe)
      expect(me.workspace.editorSourceMode).toBe(false)
    }
  })

  test("a member is refused and nothing changes", async () => {
    const before = await storedEditor()
    const exit = await exitAs(database, member.actor)(updateEditor.execute({ sourceMode: true }))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "Forbidden" })
    }
    expect(await storedEditor()).toEqual(before)
    expect(await trailRows("workspace.editor_updated")).toHaveLength(0)
    expect((await runAs(database, member.actor)(getMe)).workspace.editorSourceMode).toBe(false)
  })

  test("an admin turns it on and off: recorded, announced, and seen by everyone", async () => {
    const watcher = await subscribe(member.actor)
    try {
      await runAs(database, admin.actor)(updateEditor.execute({ sourceMode: true }))
      for (const person of [owner, admin, member]) {
        const me = await runAs(database, person.actor)(getMe)
        expect(me.workspace.editorSourceMode).toBe(true)
      }
      await runAs(database, admin.actor)(updateEditor.execute({ sourceMode: false }))
      expect((await runAs(database, member.actor)(getMe)).workspace.editorSourceMode).toBe(false)
      const announced = () =>
        watcher.received.filter((event) => event._tag === "WorkspaceUpdated").length
      await eventually(() => announced() >= 2)
      // Turning it off is announced too, so open source-mode tabs return to live preview.
      expect(announced()).toBe(2)
    } finally {
      await watcher.stop()
    }
    const rows = await trailRows("workspace.editor_updated")
    expect(rows.map((row) => [row.actor_id, row.details])).toEqual([
      [admin.userId, { sourceMode: true }],
      [admin.userId, { sourceMode: false }],
    ])
  })

  test("other settings writes keep the editor switch", async () => {
    await runAs(database, admin.actor)(updateEditor.execute({ sourceMode: true }))
    await runAs(
      database,
      admin.actor,
    )(updateRetention.execute({ trailRetentionDays: 400, softDeleteRetentionDays: 20 }))
    const workspace = await runAs(database, admin.actor)(getWorkspace)
    expect(workspace.settings.editor).toEqual({ sourceMode: true })
    // The general settings form sends the whole settings document back.
    await runAs(
      database,
      admin.actor,
    )(
      updateWorkspace.execute({
        settings: { ...workspace.settings, membersCanInvite: !workspace.settings.membersCanInvite },
      }),
    )
    expect(await storedEditor()).toEqual({ sourceMode: true })
    expect((await runAs(database, member.actor)(getMe)).workspace.editorSourceMode).toBe(true)
  })
})

describe("personal source-mode opt-in", () => {
  test("defaults to off", async () => {
    const me = await runAs(database, other.actor)(getMe)
    expect(me.editor).toEqual({ sourceMode: false, vimKeys: false })
  })

  test("changes only my preferences and records a trail row naming me", async () => {
    const me = await runAs(
      database,
      member.actor,
    )(updateEditorPrefs.execute({ sourceMode: true, vimKeys: true }).pipe(Effect.andThen(getMe)))
    expect(me.editor).toEqual({ sourceMode: true, vimKeys: true })
    expect((await runAs(database, other.actor)(getMe)).editor).toEqual({
      sourceMode: false,
      vimKeys: false,
    })
    const rows = await trailRows("profile.editor_updated")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actor_id: member.userId,
      entity_id: member.userId,
      entity_type: "user",
      diff: { editorSourceMode: [false, true], editorVimKeys: [false, true] },
    })
  })

  test("turning source mode off records just that change and keeps Vim keys stored", async () => {
    const me = await runAs(
      database,
      member.actor,
    )(updateEditorPrefs.execute({ sourceMode: false, vimKeys: true }).pipe(Effect.andThen(getMe)))
    expect(me.editor).toEqual({ sourceMode: false, vimKeys: true })
    const rows = await trailRows("profile.editor_updated")
    expect(rows).toHaveLength(2)
    expect(rows[1]?.entity_id).toBe(member.userId)
    expect(rows[1]?.diff).toEqual({ editorSourceMode: [true, false] })
  })

  test("saving the same values writes nothing and records nothing", async () => {
    const before = await trailRows("profile.editor_updated")
    await runAs(
      database,
      member.actor,
    )(updateEditorPrefs.execute({ sourceMode: false, vimKeys: true }))
    expect(await trailRows("profile.editor_updated")).toHaveLength(before.length)
  })

  test("my other tabs hear of a change; nobody else does", async () => {
    // Every tab subscribes to `workspace` and `inbox`.
    const mine = await subscribe(member.actor, ["workspace", "inbox"])
    const theirs = await subscribe(other.actor, ["workspace", "inbox"])
    try {
      await runAs(
        database,
        member.actor,
      )(updateEditorPrefs.execute({ sourceMode: true, vimKeys: true }))
      // A workspace event both receive, after which theirs would have arrived too.
      await runAs(database, admin.actor)(updateEditor.execute({ sourceMode: false }))
      await eventually(() => seen(mine, "WorkspaceUpdated") && seen(theirs, "WorkspaceUpdated"))
      expect(mine.received.filter((event) => event._tag === "PreferencesChanged")).toMatchObject([
        { userId: member.userId },
      ])
      expect(seen(theirs, "PreferencesChanged")).toBe(false)
      expect(seen(theirs, "ProfileUpdated")).toBe(false)
    } finally {
      await mine.stop()
      await theirs.stop()
    }
  })

  test("nobody else sees my preferences", async () => {
    for (const viewer of [other, owner]) {
      const theirs = await runAs(database, viewer.actor)(getMe)
      expect(theirs.editor).toEqual({ sourceMode: false, vimKeys: false })
      const members = await runAs(database, viewer.actor)(listMembers)
      const mine = members.find((row) => row.userId === member.userId)
      expect(mine).toBeDefined()
      expect(JSON.stringify(mine)).not.toMatch(/editor|vim|sourceMode/i)
    }
  })
})
