import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createCalendar, createEvent, deleteCalendar } from "@audit/application/calendar/commands"
import * as chat from "@audit/application/chat/commands"
import { createProject } from "@audit/application/projects/commands"
import { listTrail } from "@audit/application/trail-queries"
import type { TrailEvent } from "@audit/domain/trail/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let admin: Person
let mia: Person
/** Entity ids whose trail rows only `owner` (and mia, for the DM) may read. */
let privateIds: ReadonlyArray<string>
let projectId: string

const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

/** Every trail row `person` can list, paging `limit` rows at a time. */
const allRows = async (person: Person, limit: number) => {
  const rows: Array<TrailEvent> = []
  let before: number | undefined
  for (;;) {
    const page = await runAs(
      database,
      person.actor,
    )(listTrail({ limit, ...(before === undefined ? {} : { before }) }))
    if (page.nextBefore !== null) expect(page.events).toHaveLength(limit)
    rows.push(...page.events)
    if (page.nextBefore === null) return rows
    before = page.nextBefore
  }
}

const touches = (row: TrailEvent, ids: ReadonlyArray<string>) =>
  (row.entityId !== null && ids.includes(row.entityId)) ||
  ids.includes(String(row.meta.details?.["channelId"]))

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Ada", "admin")
  mia = await addPerson(database, owner, "Mia", "member")

  const project = await runAs(
    database,
    admin.actor,
  )(createProject.execute({ key: "TRAILV", name: "Trail view", visibility: "workspace" }))
  projectId = project.id

  const calendar = await runAs(
    database,
    owner.actor,
  )(createCalendar.execute({ name: "Therapy", color: "#336699", teamId: null }))
  const event = await runAs(
    database,
    owner.actor,
  )(
    createEvent.execute({
      calendarId: calendar.id,
      title: "Session with Dr. Who",
      startsAt: new Date("2026-03-01T15:00:00Z"),
      endsAt: new Date("2026-03-01T16:00:00Z"),
      allDay: false,
      timezone: "UTC",
      rrule: null,
      location: "",
      description: null,
      attendees: [],
      reminders: [],
    }),
  )
  const gone = await runAs(
    database,
    owner.actor,
  )(createCalendar.execute({ name: "Job hunt", color: "#336699", teamId: null }))
  await runAs(database, owner.actor)(deleteCalendar.execute({ calendarId: gone.id }))

  const dm = await runAs(database, owner.actor)(chat.openDm.execute({ userIds: [mia.userId] }))
  const message = await runAs(
    database,
    owner.actor,
  )(chat.postMessage.execute({ channelId: dm.id, body: paragraph("just between us") }))
  const purged = await runAs(
    database,
    mia.actor,
  )(chat.postMessage.execute({ channelId: dm.id, body: paragraph("soon purged") }))
  // A purged message leaves no entity behind; its rows still name the DM in their details.
  await database.superuser`delete from entities where id = ${purged.id}`

  privateIds = [calendar.id, event.eventId, gone.id, dm.id, message.id, purged.id]
}, 120_000)

afterAll(() => database.drop())

describe("trail listing visibility", () => {
  test("an admin never lists rows about another person's DMs or personal calendars", async () => {
    const rows = await allRows(admin, 3)
    expect(rows.filter((row) => touches(row, privateIds))).toEqual([])
    expect(rows.some((row) => row.action === "project.created" && row.entityId === projectId)).toBe(
      true,
    )
  })

  test("pages stay full and complete after filtering", async () => {
    const paged = await allRows(admin, 2)
    const whole = await runAs(database, admin.actor)(listTrail({ limit: 200 }))
    expect(whole.nextBefore).toBeNull()
    expect(paged.map((row) => row.seq)).toEqual(whole.events.map((row) => row.seq))
  })

  test("the owner of the calendar and the DM still lists their own rows, deleted ones too", async () => {
    const rows = await allRows(owner, 50)
    for (const id of privateIds) expect(rows.some((row) => touches(row, [id]))).toBe(true)
  })
})
