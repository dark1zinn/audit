/**
 * Calendar reads. Visibility is checked against the caller's user id so the same code serves the
 * authenticated API and the token-authenticated iCal feed.
 */
import { NotFound, ValidationError } from "@audit/domain/errors"
import type { UserId } from "@audit/domain/ids"
import * as S from "@audit/domain/calendar/schema"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { currentUser } from "../current-user.ts"
import { renderIcs, type IcsEvent } from "./ics.ts"
import { CalendarReads, type EventRow } from "./ports.ts"
import { occurrenceStarts, type SeriesTiming } from "./recurrence.ts"

type Occurrence = S.EventOccurrence

const parseDate = (value: string, field: string) => {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? Effect.fail(new ValidationError({ message: "invalid date", field }))
    : Effect.succeed(date)
}

/** Live calendars the user can see, with their entity version. */
export const calendarsVisibleTo = (userId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* CalendarReads
    return yield* reads.listVisibleCalendars(userId)
  })

/**
 * Expanded occurrences of every visible event overlapping [from, to), sorted by start. A series
 * whose rule cannot be expanded (the rule library gives up past its iteration cap) shows only its
 * edited occurrences, and is logged, so it cannot fail everyone's calendar.
 */
export const occurrencesIn = (userId: UserId, from: Date, to: Date) =>
  Effect.gen(function* () {
    const reads = yield* CalendarReads
    const rows = yield* reads.listVisibleEvents(userId)
    const seriesRows = rows.filter((r) => r.ev.recurrenceParentId === null)
    const overrideRows = rows.filter((r) => r.ev.recurrenceParentId !== null)
    const seriesIds = seriesRows.map((r) => r.ev.id)
    const attendeeRows = yield* reads.listAttendeesOf(seriesIds)
    const reminderRows = yield* reads.listRemindersOf(seriesIds)

    const linkRefs = yield* reads.listScheduledLinks(seriesIds)
    const linkTargetIds = [...new Set(linkRefs.map((r) => r.targetId))]
    const linkTargetRows = yield* reads.listLinkTargets(linkTargetIds)
    const readable = new Set(yield* reads.listVisibleIds(userId, linkTargetIds))
    const linkKinds: Record<string, S.EventLinkKind | undefined> = {
      task: "task",
      doc: "doc",
      message: "thread",
    }
    // Links to items the viewer cannot read are left out: their kind and id would leak.
    const linkByTarget = new Map<string, S.EventLink>()
    for (const row of linkTargetRows) {
      const kind = linkKinds[row.type]
      if (kind === undefined || row.deletedAt !== null || !readable.has(row.id)) continue
      linkByTarget.set(row.id, { kind, id: row.id, title: row.title })
    }
    const linksBySeries = new Map<string, S.EventLink[]>()
    for (const ref of linkRefs) {
      const link = linkByTarget.get(ref.targetId)
      if (link === undefined) continue
      linksBySeries.set(ref.sourceId, [...(linksBySeries.get(ref.sourceId) ?? []), link])
    }

    const out: Occurrence[] = []
    const overlaps = (start: Date, end: Date) =>
      start.getTime() < to.getTime() && end.getTime() > from.getTime()

    for (const series of seriesRows) {
      const ev = series.ev
      const timing: SeriesTiming = {
        startsAt: ev.startsAt,
        endsAt: ev.endsAt,
        timezone: ev.timezone,
        rrule: ev.rrule,
        exdates: ev.exdates,
      }
      const attendees = attendeeRows
        .filter((a) => a.eventId === ev.id)
        .map((a) => ({
          principalType: a.principalType,
          principalId: a.principalId,
          response: a.response,
        }))
      const reminders = reminderRows.filter((r) => r.eventId === ev.id).map((r) => r.minutesBefore)
      const links = linksBySeries.get(ev.id) ?? []
      const base = (start: Date, end: Date): Occurrence => ({
        eventId: ev.id,
        calendarId: ev.calendarId,
        title: series.title,
        occurrenceStart: start,
        startsAt: start,
        endsAt: end,
        allDay: ev.allDay,
        timezone: ev.timezone,
        rrule: ev.rrule,
        isOverride: false,
        location: ev.location,
        description: ev.description,
        attendees,
        reminders,
        links,
        version: series.version,
        createdBy: series.createdBy,
      })
      const overrides = overrideRows.filter((o) => o.ev.recurrenceParentId === ev.id)
      const byOriginal = new Map(
        overrides
          .filter((o) => o.ev.originalStart !== null)
          .map((o) => [o.ev.originalStart?.getTime() ?? 0, o] as const),
      )
      let starts: ReadonlyArray<Date>
      try {
        starts = occurrenceStarts(timing, from, to)
      } catch (error) {
        yield* Effect.logWarning("Skipped a recurring event that could not be expanded").pipe(
          Effect.annotateLogs({ eventId: ev.id, rrule: ev.rrule, error: String(error) }),
        )
        starts = []
      }
      const startMs = new Set(starts.map((s) => s.getTime()))
      for (const start of starts) {
        const override = byOriginal.get(start.getTime())
        if (!override) {
          const end = new Date(start.getTime() + (ev.endsAt.getTime() - ev.startsAt.getTime()))
          out.push(base(start, end))
          continue
        }
        if (overlaps(override.ev.startsAt, override.ev.endsAt))
          out.push(overrideOccurrence(override, series.title, ev, attendees, reminders, links))
      }
      for (const override of overrides) {
        const original = override.ev.originalStart?.getTime()
        if (original === undefined || startMs.has(original)) continue
        if (overlaps(override.ev.startsAt, override.ev.endsAt))
          out.push(overrideOccurrence(override, series.title, ev, attendees, reminders, links))
      }
    }
    out.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
    return out
  })

const overrideOccurrence = (
  override: {
    ev: EventRow
    title: string
    version: number
    createdBy: UserId | null
  },
  seriesTitle: string,
  series: EventRow,
  attendees: Occurrence["attendees"],
  reminders: ReadonlyArray<number>,
  links: ReadonlyArray<S.EventLink>,
): Occurrence => ({
  eventId: override.ev.id,
  calendarId: override.ev.calendarId,
  title: override.title || seriesTitle,
  occurrenceStart: override.ev.originalStart ?? override.ev.startsAt,
  startsAt: override.ev.startsAt,
  endsAt: override.ev.endsAt,
  allDay: override.ev.allDay,
  timezone: override.ev.timezone,
  rrule: series.rrule,
  isOverride: true,
  location: override.ev.location,
  description: override.ev.description,
  attendees,
  reminders: [...reminders],
  version: override.version,
  createdBy: override.createdBy,
  links: [...links],
})

/** Live calendars the caller can see. */
export const listCalendars = () =>
  Effect.gen(function* () {
    const userId = yield* currentUser("calendar.list")
    return yield* calendarsVisibleTo(userId)
  }).pipe(Effect.withSpan("calendar.list"))

/** The widest window `listEvents` expands: a year, plus a day for time zones. */
const MAX_WINDOW_MS = 367 * 24 * 60 * 60 * 1000

/** The caller's occurrences in the query window. */
export const listEvents = (query: S.EventsQuery) =>
  Effect.gen(function* () {
    const userId = yield* currentUser("event.list")
    const from = yield* parseDate(query.from, "from")
    const to = yield* parseDate(query.to, "to")
    if (to.getTime() <= from.getTime())
      return yield* Effect.fail(
        new ValidationError({ message: "to must be after from", field: "to" }),
      )
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS)
      return yield* Effect.fail(
        new ValidationError({ message: "the window may span at most a year", field: "to" }),
      )
    return yield* occurrencesIn(userId, from, to)
  }).pipe(Effect.withSpan("event.list"))

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex")

/** The UID a series and its edited occurrences share in the iCal feed. */
export const icsUid = (eventId: string) => `${eventId}@audit`

/**
 * The caller's live series and edited occurrences as iCal components. A series is one VEVENT with
 * its RRULE and EXDATEs; each override is a VEVENT with RECURRENCE-ID under the series UID.
 */
const feedEvents = (userId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* CalendarReads
    const rows = yield* reads.listVisibleEvents(userId)
    const series = new Map(
      rows.filter((r) => r.ev.recurrenceParentId === null).map((r) => [r.ev.id, r] as const),
    )
    const out: IcsEvent[] = []
    for (const { ev, title } of series.values()) {
      out.push({
        uid: icsUid(ev.id),
        title,
        location: ev.location,
        allDay: ev.allDay,
        timezone: ev.timezone,
        startsAt: ev.startsAt,
        endsAt: ev.endsAt,
        rrule: ev.rrule,
        exdates: ev.exdates,
        recurrence: null,
      })
    }
    for (const { ev, title } of rows) {
      if (ev.recurrenceParentId === null || ev.originalStart === null) continue
      const parent = series.get(ev.recurrenceParentId)
      if (parent === undefined) continue
      out.push({
        uid: icsUid(parent.ev.id),
        title: title || parent.title,
        location: ev.location,
        allDay: ev.allDay,
        timezone: ev.timezone,
        startsAt: ev.startsAt,
        endsAt: ev.endsAt,
        rrule: null,
        exdates: [],
        recurrence: {
          at: ev.originalStart,
          timezone: parent.ev.timezone,
          allDay: parent.ev.allDay,
        },
      })
    }
    return out
  })

/** Serves the caller's feed for a feed token. Unknown tokens are NotFound. */
export const icalFeed = (token: string) =>
  Effect.gen(function* () {
    const reads = yield* CalendarReads
    const userId = yield* reads.findUserByIcalTokenHash(tokenHash(token))
    if (userId === undefined)
      return yield* Effect.fail(new NotFound({ entity: "ical_feed", id: "token" }))
    const components = yield* feedEvents(userId)
    return renderIcs(components, new Date())
  }).pipe(Effect.withSpan("ical.feed"))
