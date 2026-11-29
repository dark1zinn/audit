/**
 * Event reminders. Each (series, minutes before, occurrence) has at most one queued job, keyed by
 * a singleton key. A job re-checks that its occurrence is still the next effective start before it
 * notifies, so edits and deletes invalidate queued jobs without needing to find them.
 */
import type { EventId, UserId } from "@audit/domain/ids"
import { defineJob, Jobs } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { notify } from "../notifications/notify.ts"
import { CalendarStore } from "./ports.ts"
import { nextOccurrence } from "./recurrence.ts"

const MINUTE = 60 * 1000
const MAX_SKIPPED_OCCURRENCES = 50

export const ReminderData = Schema.Struct({
  eventId: Schema.String,
  startsAt: Schema.String,
  minutesBefore: Schema.Number,
})

export const calendarReminderJob = defineJob("calendar.reminder", ReminderData)

/**
 * The earliest effective start (override-aware, exdate-aware) of a series strictly after `after`,
 * or null when none is scheduled. A rule the library cannot step through (past its iteration cap)
 * schedules no reminder from its rule, rather than failing the command that edited it.
 */
export const nextEffectiveStart = (seriesId: EventId, after: Date) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const series = yield* store.findLiveEvent(seriesId)
    if (!series) return null
    const overrides = yield* store.listLiveOverrides(seriesId)
    const timing = {
      startsAt: series.startsAt,
      endsAt: series.endsAt,
      timezone: series.timezone,
      rrule: series.rrule,
      exdates: series.exdates,
    }
    let candidate: Date | null = null
    let cursor = after
    try {
      for (let i = 0; i < MAX_SKIPPED_OCCURRENCES; i++) {
        const occurrence = nextOccurrence(timing, cursor)
        if (occurrence === null) break
        const override = overrides.find((o) => o.originalStart?.getTime() === occurrence.getTime())
        if (!override) {
          candidate = occurrence
          break
        }
        if (override.startsAt.getTime() > after.getTime()) {
          candidate = override.startsAt
          break
        }
        cursor = occurrence
      }
    } catch (error) {
      yield* Effect.logWarning(
        "Skipped reminders of a recurring event that could not be expanded",
      ).pipe(Effect.annotateLogs({ eventId: seriesId, rrule: series.rrule, error: String(error) }))
      candidate = null
    }
    for (const override of overrides) {
      if (override.startsAt.getTime() <= after.getTime()) continue
      if (candidate === null || override.startsAt.getTime() < candidate.getTime())
        candidate = override.startsAt
    }
    return candidate
  })

/** Queues the next reminder of one minute offset whose fire time is after `boundary`. */
const scheduleMinute = (seriesId: EventId, minutes: number, boundary: Date) =>
  Effect.gen(function* () {
    const start = yield* nextEffectiveStart(
      seriesId,
      new Date(boundary.getTime() + minutes * MINUTE),
    )
    if (start === null) return
    const jobs = yield* Jobs
    const fireAt = new Date(start.getTime() - minutes * MINUTE)
    const now = new Date()
    yield* jobs.enqueue(
      calendarReminderJob,
      { eventId: seriesId, startsAt: start.toISOString(), minutesBefore: minutes },
      {
        startAfter: fireAt.getTime() > now.getTime() ? fireAt : now,
        singletonKey: `${seriesId}:${minutes}:${start.getTime()}`,
      },
    )
  })

/** Queues the next reminders for every reminder offset of a series, after now. */
export const scheduleReminders = (seriesId: EventId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const minutes = yield* store.listReminderMinutes(seriesId)
    for (const minutesBefore of minutes) yield* scheduleMinute(seriesId, minutesBefore, new Date())
  })

export const calendarReminder = Command.make("calendar.reminder", {
  input: ReminderData,
  output: Schema.Void,
  authorize: () => Effect.void,
  run: (data) =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const eventId = data.eventId as EventId
      const start = new Date(data.startsAt)
      const effective = yield* nextEffectiveStart(eventId, new Date(start.getTime() - 1))
      if (effective === null || effective.getTime() !== start.getTime()) return
      const reminder = yield* store.findReminder(eventId, data.minutesBefore)
      if (reminder === undefined) return
      const series = yield* store.findEventEntity(eventId)
      const attendees = yield* store.listUserAttendeeIds(eventId)
      for (const principalId of attendees) {
        const userId = principalId as UserId
        const groupKey = `event_reminder:${eventId}:${start.getTime()}:${data.minutesBefore}`
        if (yield* store.hasNotification(userId, groupKey)) continue
        yield* notify({
          userId,
          kind: "event_reminder",
          entityId: eventId,
          projectId: series?.projectId ?? null,
          actorId: null,
          payload: {
            title: series?.title ?? "",
            startsAt: data.startsAt,
            minutesBefore: data.minutesBefore,
          },
          groupKey,
        })
      }
      yield* scheduleMinute(eventId, data.minutesBefore, start)
    }),
})
