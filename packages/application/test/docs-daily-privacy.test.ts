/**
 * Personal daily notes on every personal-data path: they reach workspace owners and admins only
 * through the recorded admin read, never through the trail (after a purge too), the access review,
 * the workspace export, another person's export or search; their owner's export includes them,
 * and deleting the owner deletes them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { exportWorkspace, workspaceExport } from "@audit/application/admin/commands"
import { accessItem, accessPerson } from "@audit/application/admin/queries"
import { purgeSoftDeletedRows } from "@audit/application/admin/retention"
import { createDoc, deleteDoc } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { openDailyNote } from "@audit/application/docs/daily"
import { adminReadDoc } from "@audit/application/docs/queries"
import * as people from "@audit/application/people/commands"
import { search } from "@audit/application/search/queries"
import { reindexSearch } from "@audit/application/search/reindex"
import { listTrail } from "@audit/application/trail-queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import {
  addPerson,
  exitAs,
  type Person,
  runAs,
  setupWorkspace,
  system,
} from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Option, Stream } from "effect"

let database: TestDatabase
let owner: Person
let admin: Person
let member: Person

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => "defect",
        onSome: (error) => (error as { readonly _tag: string })._tag,
      })
    : "success"

/** A daily note of `person` whose body holds `word`, so search can look for it. */
const noteWith = async (person: Person, date: string, word: string) => {
  const note = await runAs(database, person.actor)(openDailyNote({ date }))
  await runAs(
    database,
    person.actor,
  )(
    saveDocContent.execute({
      docId: note.id,
      ydocState: jsonToState({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: word }] }],
      }),
    }),
  )
  return note
}

/** Soft-deletes `docId` as `person`, then lets retention purge it as if the window had passed. */
const deleteAndPurge = async (person: Person, docId: DocId) => {
  await runAs(database, person.actor)(deleteDoc.execute({ docId }))
  await database.superuser`update entities set deleted_at = now() - interval '400 days'
    where deleted_at is not null`
  await runAs(database, system)(purgeSoftDeletedRows.execute({}))
  const left = await database.superuser`select 1 from entities where id = ${docId}`
  expect(left.length).toBe(0)
}

const trailOf = async (person: Person, entityId: string) =>
  (await runAs(database, person.actor)(listTrail({ entityId: entityId as EntityId }))).events

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Ada", "admin")
  member = await addPerson(database, owner, "Mia", "member")
}, 60_000)

afterAll(() => database.drop())

describe("personal daily notes and personal data", () => {
  test("their trail rows stay out of admin reach once the note is purged", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2027-01-01" }))
    await runAs(database, admin.actor)(adminReadDoc(note.id as DocId))
    const marked =
      await database.superuser`select action from trail_events where entity_id = ${note.id}
        and (meta ->> 'personal') = 'true' order by seq`
    expect(marked.map((row: { action: string }) => row.action)).toEqual([
      "doc.daily.create",
      "admin.read_private",
    ])
    // A space doc purged the same way stays readable to admins, who manage every doc.
    const shared = await runAs(
      database,
      member.actor,
    )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title: "Shared minutes" }))
    await deleteAndPurge(member, note.id as DocId)
    await deleteAndPurge(member, shared.id as DocId)

    for (const person of [owner, admin]) {
      expect(await trailOf(person, note.id)).toEqual([])
      expect((await trailOf(person, shared.id)).length).toBeGreaterThan(0)
    }
  })

  test("the access review answers a note like a missing item and never lists it", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2027-01-02" }))
    for (const reviewer of [owner, admin]) {
      for (const id of [note.id, note.parentId]) {
        const exit = await exitAs(database, reviewer.actor)(accessItem(id as EntityId))
        expect(failureTag(exit)).toBe("NotFound")
      }
      const person = await runAs(database, reviewer.actor)(accessPerson(member.userId))
      const reached = person.grants.map((grant) => grant.entityId as string)
      expect(reached).not.toContain(note.id)
      expect(reached).not.toContain(note.parentId)
    }
  })

  test("the workspace export leaves notes out", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2027-01-03" }))
    const out = await runAs(
      database,
      owner.actor,
    )(
      Effect.gen(function* () {
        yield* exportWorkspace.execute({})
        const chunks: Array<Uint8Array> = []
        yield* Stream.runForEach(yield* workspaceExport, (chunk) =>
          Effect.sync(() => chunks.push(chunk)),
        )
        return new TextDecoder().decode(Buffer.concat(chunks))
      }),
    )
    expect(out.length).toBeGreaterThan(0)
    expect(out).not.toContain(note.id)
    expect(out).not.toContain(note.parentId)
  })

  test("the owner's export includes their notes, nobody else's does", async () => {
    const note = await noteWith(member, "2027-01-04", "Lighthouse")
    const mine = await runAs(database, member.actor)(people.exportMine.execute())
    expect(mine.docs).toContainEqual(
      expect.objectContaining({ id: note.id, title: "2027-01-04", contentText: "Lighthouse" }),
    )
    for (const person of [owner, admin]) {
      const theirs = await runAs(database, person.actor)(people.exportMine.execute())
      expect(theirs.docs.map((doc) => doc.id)).not.toContain(note.id)
    }
  })

  test("a search reindex keeps notes visible to their owner alone", async () => {
    const note = await noteWith(member, "2027-01-05", "Quokkaborough")
    await database.superuser`update entities set search_text = '' where id = ${note.id}`
    await runAs(database, owner.actor)(reindexSearch)
    const hitIds = async (person: Person) =>
      (await runAs(database, person.actor)(search({ q: "Quokkaborough" }))).hits.map(
        (hit) => hit.entityId as string,
      )
    expect(await hitIds(member)).toContain(note.id)
    expect(await hitIds(owner)).not.toContain(note.id)
    expect(await hitIds(admin)).not.toContain(note.id)
  })

  test("deleting a member deletes their notes, which then answer NotFound to the admin read", async () => {
    const leaver = await addPerson(database, owner, "Lev", "member")
    const note = await runAs(database, leaver.actor)(openDailyNote({ date: "2027-01-06" }))
    await runAs(database, owner.actor)(people.deleteMember.execute(leaver.userId))

    const rows = await database.superuser`select id from entities
      where id in (${note.id}, ${note.parentId}) and deleted_at is not null`
    expect(rows.length).toBe(2)
    const exit = await exitAs(database, admin.actor)(adminReadDoc(note.id as DocId))
    expect(failureTag(exit)).toBe("NotFound")
    const [deleted] = await database.superuser`select meta -> 'details' as details
      from trail_events where entity_id = ${leaver.userId} and action = 'member.deleted'`
    expect(deleted?.details).toMatchObject({ deletedPersonalDocCount: 2 })
  })
})
