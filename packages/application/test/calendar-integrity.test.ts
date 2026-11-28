import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createCalendar,
  createEvent,
  deleteEvent,
  updateEvent,
} from "@audit/application/calendar/commands"
import { listEvents } from "@audit/application/calendar/queries"
import { createTeam, deactivateMember } from "@audit/application/identity/commands"
import { createProject } from "@audit/application/projects/commands"
import { EventBus } from "@audit/application/shared/event-bus"
import { CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import type { CalendarId, ProjectId, UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let bob: Person
let calendarId: CalendarId

const WINDOW = { from: "2026-03-01T00:00:00Z", to: "2026-04-01T00:00:00Z" }

const eventInput = (overrides: Partial<Record<string, unknown>> = {}) => ({
  calendarId,
  title: "Weekly",
  startsAt: new Date("2026-03-02T09:00:00Z"),
  endsAt: new Date("2026-03-02T09:30:00Z"),
  allDay: false,
  timezone: "UTC",
  rrule: "FREQ=WEEKLY;COUNT=4",
  location: "",
  description: null,
  attendees: [],
  reminders: [],
  ...overrides,
})

/** The typed failure of `effect` run as the owner, "success", or "defect". */
const outcomeOf = async <A, E>(effect: Effect.Effect<A, E, TestServices | CurrentActor>) => {
  const exit = await exitAs(database, owner.actor)(effect)
  if (Exit.isSuccess(exit)) return "success"
  return Option.getOrElse(Cause.findErrorOption(exit.cause), () => "defect" as const)
}

const listAs = (person: Person) => runAs(database, person.actor)(listEvents(WINDOW))

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  bob = await addPerson(database, owner, "Bob", "member")
  const cal = await runAs(
    database,
    owner.actor,
  )(createCalendar.execute({ name: "Integrity", color: "#336699", teamId: null }))
  calendarId = cal.id
}, 120_000)

afterAll(() => database.drop())

describe("calendar integrity", () => {
  test("creating a project calendar announces its project", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "CALEV", name: "Calendar events" }))
    const published: Array<DomainEvent> = []
    const created = await database.runtime.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus
        const capturing = EventBus.of({
          ...bus,
          publish: (events) => Effect.sync(() => published.push(...events)),
        })
        return yield* createCalendar
          .execute({ name: "Releases", color: "#336699", projectId: project.id as ProjectId })
          .pipe(Effect.provideService(EventBus, capturing))
      }).pipe(Effect.provideService(CurrentActor, owner.actor)),
    )
    const announced = published.filter(
      (event) => event._tag === "CalendarChanged" && event.entityId === created.id,
    )
    expect(announced.map((event) => event.projectId)).toEqual([project.id])
  })

  test("an occurrence start that is not an occurrence of the series is refused", async () => {
    const series = await runAs(database, owner.actor)(createEvent.execute(eventInput()))
    const bogus = new Date("2026-03-04T09:00:00Z")
    expect(
      await outcomeOf(
        updateEvent.execute({
          eventId: series.eventId,
          patch: { scope: "this", occurrenceStart: bogus, title: "Ghost", version: 1 },
        }),
      ),
    ).toMatchObject({ _tag: "ValidationError", field: "occurrenceStart" })
    expect(
      await outcomeOf(
        deleteEvent.execute({
          eventId: series.eventId,
          patch: { scope: "following", occurrenceStart: bogus, version: 1 },
        }),
      ),
    ).toMatchObject({ _tag: "ValidationError", field: "occurrenceStart" })
    const occurrences = (await listAs(owner)).filter((o) => o.eventId === series.eventId)
    expect(occurrences.map((o) => o.startsAt.toISOString())).toEqual([
      "2026-03-02T09:00:00.000Z",
      "2026-03-09T09:00:00.000Z",
      "2026-03-16T09:00:00.000Z",
      "2026-03-23T09:00:00.000Z",
    ])

    // A real occurrence is still editable.
    expect(
      await outcomeOf(
        updateEvent.execute({
          eventId: series.eventId,
          patch: {
            scope: "this",
            occurrenceStart: new Date("2026-03-09T09:00:00Z"),
            title: "Moved",
            version: 1,
          },
        }),
      ),
    ).toBe("success")
  })

  test("a malformed attendee id is refused as invalid input", async () => {
    // As untrusted callers (the HTTP contract, AI tools) send it: decoded first.
    expect(
      await outcomeOf(
        createEvent.executeUnknown(
          eventInput({ attendees: [{ principalType: "user", principalId: "not-a-uuid" }] }),
        ),
      ),
    ).toMatchObject({ _tag: "ValidationError" })
  })

  test("an attendee or reminder listed twice is kept once", async () => {
    const bobAttendee = { principalType: "user" as const, principalId: bob.userId }
    const event = await runAs(
      database,
      owner.actor,
    )(
      createEvent.execute(
        eventInput({
          title: "Twice",
          rrule: null,
          attendees: [bobAttendee, bobAttendee],
          reminders: [15, 15],
        }),
      ),
    )
    const seen = (await listAs(bob)).find((o) => o.eventId === event.eventId)
    expect(seen?.attendees).toEqual([{ ...bobAttendee, response: "needs_action" }])
    expect(seen?.reminders).toEqual([15])

    expect(
      await outcomeOf(
        updateEvent.execute({
          eventId: event.eventId,
          patch: {
            scope: "all",
            attendees: [bobAttendee, bobAttendee],
            reminders: [30, 30],
            version: seen!.version,
          },
        }),
      ),
    ).toBe("success")
  })

  test("attendees naming no active member or invitable team are refused alike", async () => {
    const asOwner = runAs(database, owner.actor)
    const leaver = await addPerson(database, owner, "Leaver", "member")
    await asOwner(deactivateMember.execute(leaver.userId as UserId))
    const team = await asOwner(createTeam.execute({ name: "Design", slug: "design" }))
    const project = await asOwner(createProject.execute({ key: "OTHER", name: "Other" }))
    const [projectTeam] = await database.superuser`
      select id from teams where project_id = ${project.id}`
    const missing = "0190a000-0000-7000-8000-00000000beef"

    const invite = (principalType: "user" | "team", principalId: string) =>
      outcomeOf(
        createEvent.execute(
          eventInput({ title: "Invite", rrule: null, attendees: [{ principalType, principalId }] }),
        ),
      )
    const unknownPerson = { _tag: "ValidationError", message: "Unknown person" }
    const unknownTeam = { _tag: "ValidationError", message: "Unknown team" }
    expect(await invite("user", missing)).toMatchObject(unknownPerson)
    expect(await invite("user", leaver.userId)).toMatchObject(unknownPerson)
    expect(await invite("team", missing)).toMatchObject(unknownTeam)
    expect(await invite("team", projectTeam.id)).toMatchObject(unknownTeam)
    expect(await invite("team", team)).toBe("success")
    expect(await invite("user", bob.userId)).toBe("success")
  })
})
