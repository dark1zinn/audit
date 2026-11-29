import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createCalendar,
  createEvent,
  deleteCalendar,
  deleteEvent,
  importIcs,
  linkEvent,
  rsvp,
  unlinkEvent,
  updateCalendar,
  updateEvent,
} from "@audit/application/calendar/commands"
import { createDoc } from "@audit/application/docs/commands"
import { archiveProject, createProject } from "@audit/application/projects/commands"
import type { CurrentActor } from "@audit/domain/actor"
import type { CalendarId, DocId, EventId, ProjectId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, type Effect, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let bob: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  bob = await addPerson(database, owner, "Bob", "member")
}, 60_000)

afterAll(() => database.drop())

/** The tag of the typed failure of `effect` run as `person`, or "success". */
const outcomeAs =
  (person: Person) =>
  async <A, E>(effect: Effect.Effect<A, E, TestServices | CurrentActor>) => {
    const exit = await exitAs(database, person.actor)(effect)
    if (Exit.isSuccess(exit)) return "success"
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    return error !== null && typeof error === "object" && "_tag" in error ? error._tag : "defect"
  }

const ICS = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:archived-import@test",
  "DTSTART:20260310T090000Z",
  "DTEND:20260310T100000Z",
  "SUMMARY:Imported",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n")

describe("archived projects reject calendar writes", () => {
  test("every calendar and event write in an archived project is refused", async () => {
    const asOwner = runAs(database, owner.actor)
    const project = await asOwner(
      createProject.execute({ key: "CALARC", name: "Calendar archive" }),
    )
    const projectId = project.id as ProjectId
    const other = await asOwner(createProject.execute({ key: "CALOK", name: "Still open" }))
    const doc = await asOwner(createDoc.execute({ parentId: other.id as ProjectId, title: "Plan" }))
    const linked = await asOwner(
      createDoc.execute({ parentId: other.id as ProjectId, title: "Spec" }),
    )
    const calendar = await asOwner(
      createCalendar.execute({ name: "Releases", color: "#336699", projectId }),
    )
    const calendarId = calendar.id as CalendarId
    const event = await asOwner(
      createEvent.execute({
        calendarId,
        title: "Launch",
        startsAt: new Date("2026-03-02T09:00:00Z"),
        endsAt: new Date("2026-03-02T10:00:00Z"),
        allDay: false,
        timezone: "UTC",
        rrule: null,
        location: "",
        description: null,
        attendees: [{ principalType: "user", principalId: bob.userId }],
        reminders: [],
      }),
    )
    const eventId = event.eventId as EventId
    await asOwner(linkEvent.execute({ eventId, kind: "doc", targetId: linked.id as DocId }))
    await asOwner(archiveProject.execute({ projectId }))

    const owners = outcomeAs(owner)
    expect({
      createCalendar: await owners(
        createCalendar.execute({ name: "Another", color: "#336699", projectId }),
      ),
      updateCalendar: await owners(
        updateCalendar.execute({
          calendarId,
          patch: { name: "Renamed", version: calendar.version },
        }),
      ),
      createEvent: await owners(
        createEvent.execute({
          calendarId,
          title: "Late",
          startsAt: new Date("2026-03-03T09:00:00Z"),
          endsAt: new Date("2026-03-03T10:00:00Z"),
          allDay: false,
          timezone: "UTC",
          rrule: null,
          location: "",
          description: null,
          attendees: [],
          reminders: [],
        }),
      ),
      updateEvent: await owners(
        updateEvent.execute({ eventId, patch: { scope: "all", title: "Moved", version: 1 } }),
      ),
      linkEvent: await owners(
        linkEvent.execute({ eventId, kind: "doc", targetId: doc.id as DocId }),
      ),
      unlinkEvent: await owners(
        unlinkEvent.execute({ eventId, kind: "doc", targetId: linked.id as DocId }),
      ),
      importIcs: await owners(importIcs.execute({ calendarId, ics: ICS })),
      rsvp: await outcomeAs(bob)(rsvp.execute({ eventId, response: "accepted" })),
      deleteEvent: await owners(
        deleteEvent.execute({ eventId, patch: { scope: "all", version: 1 } }),
      ),
      deleteCalendar: await owners(deleteCalendar.execute({ calendarId })),
    }).toEqual({
      createCalendar: "Forbidden",
      updateCalendar: "Forbidden",
      createEvent: "Forbidden",
      updateEvent: "Forbidden",
      linkEvent: "Forbidden",
      unlinkEvent: "Forbidden",
      importIcs: "Forbidden",
      rsvp: "Forbidden",
      deleteEvent: "Forbidden",
      deleteCalendar: "Forbidden",
    })
  })
})
