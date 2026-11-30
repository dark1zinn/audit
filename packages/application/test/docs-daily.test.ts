import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { grantDocAccess } from "@audit/application/docs/commands"
import { openDailyNote, setProjectDailyNotes } from "@audit/application/docs/daily"
import { adminMemberDocs, adminReadDoc, getDoc, spaceTree } from "@audit/application/docs/queries"
import { createProject } from "@audit/application/projects/commands"
import { switchDocs } from "@audit/application/search/queries"
import { listTrail } from "@audit/application/trail-queries"
import type { DocId, EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let admin: Person
let member: Person
let other: Person
let projectId: ProjectId

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => "defect",
        onSome: (error) => (error as { readonly _tag: string })._tag,
      })
    : "success"

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Ada", "admin")
  member = await addPerson(database, owner, "Mia", "member")
  other = await addPerson(database, owner, "Oto", "member")
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "DAY", name: "Daily", visibility: "workspace" }))
  projectId = project.id as ProjectId
}, 60_000)

afterAll(() => database.drop())

describe("personal daily notes", () => {
  test("one note per day, from the template, in a private Daily notes folder", async () => {
    const first = await runAs(database, member.actor)(openDailyNote({ date: "2026-11-29" }))
    const again = await runAs(database, member.actor)(openDailyNote({ date: "2026-11-29" }))
    expect(again.id).toBe(first.id)
    expect(first).toMatchObject({ title: "2026-11-29", dailyDate: "2026-11-29", personal: true })
    expect(first.restricted).toBe(true)

    const tree = await runAs(database, member.actor)(spaceTree())
    const folder = tree.find((doc) => doc.id === first.parentId)
    expect(folder).toMatchObject({ title: "Daily notes", personal: true, restricted: true })
    const next = await runAs(database, member.actor)(openDailyNote({ date: "2026-11-30" }))
    expect(next.parentId).toBe(first.parentId)

    const detail = await runAs(database, member.actor)(getDoc(first.id))
    expect(detail.myRole).toBe("manager")
    const actions =
      await database.superuser`select action from trail_events where entity_id in (${first.id}, ${first.parentId}) order by seq`
    expect(actions.map((row: { action: string }) => row.action)).toEqual([
      "doc.daily.folder",
      "doc.daily.create",
    ])
  })

  test("other members and admins cannot see a personal note anywhere", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2026-12-01" }))
    for (const person of [other, admin, owner]) {
      expect(failureTag(await exitAs(database, person.actor)(getDoc(note.id)))).toBe("NotFound")
      const tree = await runAs(database, person.actor)(spaceTree())
      expect(tree.map((doc) => doc.id)).not.toContain(note.id)
      expect(tree.map((doc) => doc.id)).not.toContain(note.parentId)
      const hits = await runAs(database, person.actor)(switchDocs({ q: "2026-12-01" }))
      expect(hits.map((hit) => hit.docId)).not.toContain(note.id)
    }
  })

  test("admins reach a personal note only through the recorded admin read", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2026-12-02" }))
    const trailCount = async () =>
      (
        await database.superuser`select 1 from trail_events where entity_id = ${note.id} and action = 'admin.read_private'`
      ).length
    const before = await trailCount()
    const read = await runAs(database, admin.actor)(adminReadDoc(note.id as DocId))
    expect(read).toMatchObject({ id: note.id, title: "2026-12-02" })
    expect(read.markdown).toContain("2026-12-02")
    expect(await trailCount()).toBe(before + 1)

    expect(failureTag(await exitAs(database, other.actor)(adminReadDoc(note.id as DocId)))).toBe(
      "Forbidden",
    )
  })

  test("admins list a member's notes only through a recorded listing, and read one with its content", async () => {
    const note = await runAs(database, other.actor)(openDailyNote({ date: "2026-12-04" }))
    const listed = async () =>
      (
        await database.superuser`select 1 from trail_events where entity_id = ${other.userId}
          and action = 'admin.private_docs_listed'`
      ).length
    const before = await listed()
    const listing = await runAs(database, admin.actor)(adminMemberDocs(other.userId as UserId))
    // The notes only, newest day first; the "Daily notes" folder is not a note.
    expect(listing.map((item) => item.id)).toEqual([note.id])
    expect(listing[0]).toMatchObject({ title: "2026-12-04", dailyDate: "2026-12-04" })
    expect(await listed()).toBe(before + 1)

    const read = await runAs(database, admin.actor)(adminReadDoc(note.id as DocId))
    expect(read.content).toMatchObject({ type: "doc" })

    expect(
      failureTag(await exitAs(database, member.actor)(adminMemberDocs(other.userId as UserId))),
    ).toBe("Forbidden")
    expect(await listed()).toBe(before + 1)
  })

  test("the owner can share a note like any other doc", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2026-12-03" }))
    await runAs(
      database,
      member.actor,
    )(
      grantDocAccess.execute({
        docId: note.id,
        principalType: "user",
        principalId: other.userId,
        role: "viewer",
      }),
    )
    const detail = await runAs(database, other.actor)(getDoc(note.id))
    expect(detail.myRole).toBe("viewer")
  })
})

describe("shared project daily notes", () => {
  test("are off until the project turns them on, then visible with project access", async () => {
    const off = await exitAs(
      database,
      member.actor,
    )(openDailyNote({ date: "2026-11-29", projectId }))
    expect(failureTag(off)).toBe("Forbidden")

    await runAs(database, owner.actor)(setProjectDailyNotes.execute({ projectId, enabled: true }))
    const note = await runAs(
      database,
      member.actor,
    )(openDailyNote({ date: "2026-11-29", projectId }))
    expect(note).toMatchObject({ projectId, dailyDate: "2026-11-29", personal: false })
    const same = await runAs(
      database,
      other.actor,
    )(openDailyNote({ date: "2026-11-29", projectId }))
    expect(same.id).toBe(note.id)
    expect((await runAs(database, admin.actor)(getDoc(note.id))).myRole).toBe("manager")

    const trail = await runAs(
      database,
      owner.actor,
    )(listTrail({ entityId: projectId as EntityId, action: "project.daily_notes" }))
    expect(trail.events).toHaveLength(1)
  })

  test("only project managers change the setting", async () => {
    const exit = await exitAs(
      database,
      member.actor,
    )(setProjectDailyNotes.execute({ projectId, enabled: false }))
    expect(failureTag(exit)).toBe("Forbidden")
  })
})
