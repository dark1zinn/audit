import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createCalendar, createEvent } from "@audit/application/calendar/commands"
import { calendarReminderJob } from "@audit/application/calendar/reminders"
import { listEvents } from "@audit/application/calendar/queries"
import type { CalendarId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import type { CurrentActor } from "@audit/domain/actor"
import { Cause, Exit, Option, type Effect } from "effect"

let database: TestDatabase
let owner: Person
let calendarId: CalendarId

const eventInput = (overrides: Partial<Record<string, unknown>> = {}) => ({
  calendarId,
  title: "Event",
  startsAt: new Date("2026-03-02T09:00:00Z"),
  endsAt: new Date("2026-03-02T09:30:00Z"),
  allDay: false,
  timezone: "UTC",
  rrule: null,
  location: "",
  description: null,
  attendees: [],
  reminders: [],
  ...overrides,
})

/** The typed failure of `effect` run as the owner, or "success". */
const failureOf = async <A, E>(effect: Effect.Effect<A, E, TestServices | CurrentActor>) => {
  const exit = await exitAs(database, owner.actor)(effect)
  if (!Exit.isFailure(exit)) return "success"
  return Option.getOrUndefined(Cause.findErrorOption(exit.cause))
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const cal = await runAs(
    database,
    owner.actor,
  )(createCalendar.execute({ name: "Bounds", color: "#336699", teamId: null }))
  calendarId = cal.id
}, 120_000)

afterAll(() => database.drop())

describe("recurrence bounds", () => {
  test("a secondly or minutely rule without COUNT or UNTIL is refused", async () => {
    for (const rrule of ["FREQ=MINUTELY", "FREQ=SECONDLY;INTERVAL=5"])
      expect(await failureOf(createEvent.execute(eventInput({ rrule })))).toMatchObject({
        _tag: "ValidationError",
        field: "rrule",
      })
    expect(
      await failureOf(createEvent.execute(eventInput({ rrule: "FREQ=MINUTELY;COUNT=30" }))),
    ).toBe("success")
  })

  test("a query window longer than a year is refused", async () => {
    expect(
      await failureOf(listEvents({ from: "2026-01-01T00:00:00Z", to: "2036-01-01T00:00:00Z" })),
    ).toMatchObject({ _tag: "ValidationError", field: "to" })
  })

  test("one series the rule library cannot expand leaves everyone's calendar working", async () => {
    const good = await runAs(database, owner.actor)(createEvent.execute(eventInput()))
    const broken = await runAs(
      database,
      owner.actor,
    )(createEvent.execute(eventInput({ title: "Broken", rrule: "FREQ=DAILY;COUNT=3" })))
    // Stored before rules were bounded: a long-running rule far from the window's start.
    await database.superuser`
      update events set rrule = 'FREQ=MINUTELY', starts_at = '2000-01-01T00:00:00Z',
        ends_at = '2000-01-01T00:01:00Z'
      where id = ${broken.eventId}`
    const occurrences = await runAs(
      database,
      owner.actor,
    )(listEvents({ from: "2026-03-01T00:00:00Z", to: "2026-03-08T00:00:00Z" }))
    expect(occurrences.some((o) => o.eventId === good.eventId)).toBe(true)
    expect(occurrences.some((o) => o.eventId === broken.eventId)).toBe(false)
  })

  test("an hourly series with a reminder schedules its next reminder", async () => {
    database.jobs.enqueued.length = 0
    const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const event = await runAs(
      database,
      owner.actor,
    )(
      createEvent.execute(
        eventInput({
          startsAt,
          endsAt: new Date(startsAt.getTime() + 15 * 60 * 1000),
          rrule: "FREQ=HOURLY",
          reminders: [10],
        }),
      ),
    )
    const reminders = database.jobs.enqueued.filter((job) => job.name === calendarReminderJob.name)
    expect(reminders.map((job) => job.data)).toEqual([
      { eventId: event.eventId, startsAt: startsAt.toISOString(), minutesBefore: 10 },
    ])
  })
})
