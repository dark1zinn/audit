/**
 * Calendar commands. A recurring event is a series row (RRULE without DTSTART; DTSTART is the
 * series `startsAt` in the event's timezone) plus child rows for edited occurrences
 * (`recurrenceParentId` + `originalStart`) and excluded starts (`exdates`). Attendees and
 * reminders belong to the series.
 */
import { Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import {
  type CalendarId,
  type EntityId,
  type EventId,
  EventId as EventIdSchema,
  type ProjectId,
  type TeamId,
  type UserId,
} from "@audit/domain/ids"
import type { ResourceAction } from "@audit/domain/permissions"
import * as S from "@audit/domain/calendar/schema"
import { createHash, randomBytes } from "node:crypto"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { cleanRichDoc } from "../rich-text.ts"
import { currentUser } from "../current-user.ts"
import {
  checkVersion,
  type EntityChanges,
  createEntity,
  lockEntity,
  softDeleteEntity,
  touchEntity,
} from "../entities.ts"
import { notify } from "../notifications/notify.ts"
import { diff, emit, record } from "../trail.ts"
import { ReferenceStore, syncReferences } from "../references.ts"
import { eventSearchText } from "../search/text.ts"
import {
  isBoundedRule,
  isOccurrence,
  isValidRule,
  countBefore,
  withCount,
  withUntil,
} from "./recurrence.ts"
import { scheduleReminders } from "./reminders.ts"
import { type ParsedEvent, parseIcs } from "./ics.ts"
import { CalendarStore, type EventRow } from "./ports.ts"
import { newId } from "../shared/ids.ts"
import { ProjectStore } from "../projects/ports.ts"
import { assertWritable } from "../projects/read.ts"

export type { EventRow }

const requireOn = (action: ResourceAction, id: EntityId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn(action, id)
  })

const requireCapability = (capability: "teams.manage") =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability(capability)
  })

const duration = (row: { startsAt: Date; endsAt: Date }) =>
  row.endsAt.getTime() - row.startsAt.getTime()

const timingOf = (row: EventRow) => ({
  startsAt: row.startsAt,
  endsAt: row.endsAt,
  timezone: row.timezone,
  rrule: row.rrule,
  exdates: row.exdates,
})

const checkTiming = (input: {
  startsAt: Date
  endsAt: Date
  rrule: string | null
  timezone: string
}) =>
  Effect.gen(function* () {
    if (input.endsAt.getTime() < input.startsAt.getTime())
      return yield* Effect.fail(
        new ValidationError({ message: "end must not precede start", field: "endsAt" }),
      )
    if (input.rrule !== null && !isValidRule(input.rrule))
      return yield* Effect.fail(
        new ValidationError({ message: "invalid recurrence rule", field: "rrule" }),
      )
    if (input.rrule !== null && !isBoundedRule(input.rrule))
      return yield* Effect.fail(
        new ValidationError({
          message: "a rule repeating more often than hourly needs COUNT or UNTIL",
          field: "rrule",
        }),
      )
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: input.timezone })
    } catch {
      return yield* Effect.fail(
        new ValidationError({ message: "unknown timezone", field: "timezone" }),
      )
    }
  })

const titleOf = (id: EventId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const row = yield* store.findEventEntity(id)
    return row?.title ?? ""
  })

const projectIdOf = (id: EventId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const row = yield* store.findEventEntity(id)
    return row?.projectId ?? null
  })

/** Loads a live (not soft-deleted) event row. */
export const loadEventRow = (eventId: EventId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const row = yield* store.findLiveEvent(eventId)
    if (!row) return yield* Effect.fail(new NotFound({ entity: "event", id: eventId }))
    return row
  })

const findOverride = (seriesId: EventId, occurrence: Date) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const overrides = yield* store.listLiveOverrides(seriesId, occurrence)
    return overrides.find((o) => o.originalStart?.getTime() === occurrence.getTime()) ?? null
  })

/**
 * Refuses an `occurrenceStart` that names no occurrence of a recurring series: neither a start
 * its rule produces nor the original start of one of its edited occurrences.
 */
const checkOccurrence = (series: EventRow, occurrence: Date | undefined) =>
  Effect.gen(function* () {
    if (occurrence === undefined || series.rrule === null) return
    if (isOccurrence(timingOf(series), occurrence)) return
    if ((yield* findOverride(series.id, occurrence)) !== null) return
    return yield* Effect.fail(
      new ValidationError({
        message: "occurrenceStart is not an occurrence of this event",
        field: "occurrenceStart",
      }),
    )
  })

const attendeeKey = (a: S.AttendeeInput) => `${a.principalType}:${a.principalId}`

/** The attendees with each principal listed once. */
const distinctAttendees = (attendees: ReadonlyArray<S.AttendeeInput>) => [
  ...new Map(attendees.map((a) => [attendeeKey(a), a] as const)).values(),
]

/**
 * Refuses attendees that name no active member, or no live team the event may invite: a workspace
 * team, or a team of the calendar's own project. Missing and hidden principals get the same answer.
 * Attendees in `kept` (already invited) are not re-checked, so a since-deactivated invitee does
 * not block edits.
 */
const checkAttendees = (
  attendees: ReadonlyArray<S.AttendeeInput>,
  projectId: ProjectId | null,
  kept: ReadonlyArray<S.AttendeeInput> = [],
) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const projects = yield* ProjectStore
    const known = new Set(kept.map(attendeeKey))
    for (const attendee of attendees) {
      if (known.has(attendeeKey(attendee))) continue
      if (attendee.principalType === "user") {
        if ((yield* authz.workspaceRole(attendee.principalId as UserId)) === null)
          return yield* new ValidationError({ message: "Unknown person", field: "attendees" })
        continue
      }
      const team = yield* projects.findLiveTeamScope(attendee.principalId as TeamId)
      if (team === undefined || (team.kind === "project" && team.projectId !== projectId))
        return yield* new ValidationError({ message: "Unknown team", field: "attendees" })
    }
  })

/** Replaces a series' attendees. Invitees can see the event rows (series and overrides)
 * themselves, not only their calendar. */
const replaceAttendees = (seriesId: EventId, attendees: ReadonlyArray<S.AttendeeInput>) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    yield* store.replaceAttendees(seriesId, attendees)
    yield* store.replaceAttendeeGrants(
      [seriesId, ...(yield* store.listChildIds(seriesId))],
      attendees,
    )
  })

/** Inserts an event row (series, single event or override) and its entity. */
const insertEvent = (input: {
  id: EventId
  calendarId: CalendarId
  projectId: ProjectId | null
  title: string
  startsAt: Date
  endsAt: Date
  allDay: boolean
  timezone: string
  rrule: string | null
  location: string
  description: unknown
  exdates?: ReadonlyArray<Date>
  recurrenceParentId?: EventId
  originalStart?: Date
}) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const description =
      input.description === null || input.description === undefined
        ? input.description
        : yield* cleanRichDoc(input.description, "description", "doc")
    yield* createEntity({
      id: input.id,
      type: "event",
      title: input.title,
      searchText: eventSearchText(description, input.location),
      parentId: input.calendarId,
      projectId: input.projectId,
    })
    yield* store.insertEvent({
      id: input.id,
      calendarId: input.calendarId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      allDay: input.allDay,
      timezone: input.timezone,
      rrule: input.rrule,
      exdates: input.exdates ?? [],
      recurrenceParentId: input.recurrenceParentId ?? null,
      originalStart: input.originalStart ?? null,
      location: input.location,
      description,
    })
  })

/**
 * Touches an event entity after its row changed. Its search text follows the stored description
 * and location, so the row is read back here rather than trusting each caller's patch.
 */
const touchEvent = (id: EventId, changes: EntityChanges = {}) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const row = yield* store.findEventText(id)
    return yield* touchEntity(id, {
      ...changes,
      searchText: eventSearchText(row?.description, row?.location ?? ""),
    })
  })

const emitEvent = (
  kind: "created" | "updated" | "deleted" | "rsvp_changed",
  calendarId: CalendarId,
  eventId: EventId,
  projectId: ProjectId | null,
  actorId: UserId,
) =>
  emit({
    _tag: "EventChanged",
    kind,
    entityId: eventId,
    projectId,
    actorId,
    version: null,
    calendarId,
    eventId,
  })

const emitCalendar = (
  kind: "created" | "updated" | "deleted",
  calendarId: CalendarId,
  projectId: ProjectId | null,
  actorId: UserId,
) =>
  emit({
    _tag: "CalendarChanged",
    kind,
    entityId: calendarId,
    projectId,
    actorId,
    version: null,
    calendarId,
  })

const calendarSummary = (id: CalendarId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const row = yield* store.findCalendar(id)
    if (!row) return yield* Effect.fail(new NotFound({ entity: "calendar", id }))
    return row
  })

/** Archived projects are read-only: refuses writes to a project calendar or its events. */
const writableProject = (projectId: ProjectId | null) =>
  projectId === null ? Effect.void : assertWritable(projectId)

const calendarOf = (id: CalendarId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const row = yield* store.findLiveCalendar(id)
    if (!row) return yield* Effect.fail(new NotFound({ entity: "calendar", id }))
    return row
  })

/** Team calendars grant editors on the team; personal ones grant the owner manager. */
const grantCalendar = (id: CalendarId, teamId: TeamId | null, userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    yield* store.insertAccessGrant(
      teamId === null
        ? {
            resourceId: id,
            principalType: "user",
            principalId: userId,
            role: "manager",
            grantedBy: userId,
          }
        : {
            resourceId: id,
            principalType: "team",
            principalId: teamId,
            role: "editor",
            grantedBy: userId,
          },
    )
  })

/** Inserts the project's default calendar; called from project creation. */
export const insertProjectCalendar = (projectId: ProjectId, name: string, userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const id = yield* newId<CalendarId>()
    yield* createEntity({ id, type: "calendar", title: name, parentId: projectId, projectId })
    yield* store.insertCalendar({
      id,
      ownerUserId: null,
      teamId: null,
      projectId,
      name,
      color: "#4f46e5",
    })
    yield* grantCalendar(id, null, userId)
    const authz = yield* Authz
    yield* authz.rebuild({ containerId: id })
  })

export const createCalendar = Command.make("calendar.create", {
  input: S.CreateCalendarInput,
  output: S.CalendarSummary,
  authorize: (input) =>
    Effect.gen(function* () {
      if (input.teamId != null && input.projectId !== undefined)
        return yield* Effect.fail(
          new ValidationError({
            message: "a calendar belongs to a team or a project, not both",
            field: "projectId",
          }),
        )
      if (input.projectId !== undefined)
        return yield* requireOn("calendar.create", input.projectId as EntityId)
      if (input.teamId != null) return yield* requireCapability("teams.manage")
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const userId = yield* currentUser("calendar.create")
      const teamId = input.teamId ?? null
      const projectId = input.projectId ?? null
      yield* writableProject(projectId)
      const id = yield* newId<CalendarId>()
      yield* createEntity({
        id,
        type: "calendar",
        title: input.name,
        parentId: projectId,
        projectId,
      })
      yield* store.insertCalendar({
        id,
        ownerUserId: teamId === null && projectId === null ? userId : null,
        teamId,
        projectId,
        name: input.name,
        color: input.color,
      })
      yield* grantCalendar(id, teamId, userId)
      const authz = yield* Authz
      yield* authz.rebuild({ containerId: id })
      yield* record({
        action: "calendar.created",
        entityId: id,
        entityType: "calendar",
        projectId,
        details: { name: input.name },
      })
      yield* emitCalendar("created", id, projectId, userId)
      return yield* calendarSummary(id)
    }),
})

export const updateCalendar = Command.make("calendar.update", {
  input: Schema.Struct({ calendarId: Schema.String, patch: S.UpdateCalendarInput }),
  output: S.CalendarSummary,
  authorize: (input) => requireOn("calendar.settings", input.calendarId as EntityId),
  run: ({ calendarId: rawId, patch }) =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const userId = yield* currentUser("calendar.update")
      const calendarId = rawId as CalendarId
      const row = yield* lockEntity(calendarId, "calendar")
      yield* checkVersion(row, patch.version)
      const cal = yield* calendarOf(calendarId)
      yield* writableProject(cal.projectId)
      yield* store.updateCalendar(calendarId, patch)
      yield* touchEntity(calendarId, patch.name !== undefined ? { title: patch.name } : {})
      yield* record({
        action: "calendar.updated",
        entityId: calendarId,
        entityType: "calendar",
        projectId: cal.projectId,
        details: { name: patch.name ?? null },
      })
      yield* emitCalendar("updated", calendarId, cal.projectId, userId)
      return yield* calendarSummary(calendarId)
    }),
})

export const deleteCalendar = Command.make("calendar.delete", {
  input: Schema.Struct({ calendarId: Schema.String }),
  output: Schema.Void,
  authorize: (input) => requireOn("calendar.delete", input.calendarId as EntityId),
  run: ({ calendarId: rawId }) =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const authz = yield* Authz
      const userId = yield* currentUser("calendar.delete")
      const calendarId = rawId as CalendarId
      const cal = yield* calendarOf(calendarId)
      yield* writableProject(cal.projectId)
      // Its events go with it, stamped alike, and its materialised access is dropped.
      yield* store.softDeleteCalendar(calendarId, new Date())
      yield* authz.rebuild({ containerId: calendarId })
      yield* record({
        action: "calendar.deleted",
        entityId: calendarId,
        entityType: "calendar",
        projectId: cal.projectId,
        details: {},
      })
      yield* emitCalendar("deleted", calendarId, cal.projectId, userId)
    }),
})

export const createEvent = Command.make("event.create", {
  input: S.EventInput,
  output: S.EventOccurrence,
  authorize: (input) => requireOn("event.create", input.calendarId as EntityId),
  run: (event) =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const userId = yield* currentUser("event.create")
      const calendarId = event.calendarId as CalendarId
      const cal = yield* calendarOf(calendarId)
      yield* writableProject(cal.projectId)
      yield* checkTiming(event)
      const attendees = distinctAttendees(event.attendees)
      yield* checkAttendees(attendees, cal.projectId)
      const reminders = [...new Set(event.reminders)]
      const id = yield* newId<EventId>()
      yield* insertEvent({
        id,
        calendarId,
        projectId: cal.projectId,
        title: event.title,
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        allDay: event.allDay,
        timezone: event.timezone,
        rrule: event.rrule,
        location: event.location,
        description: event.description,
      })
      yield* replaceAttendees(id, attendees)
      yield* store.replaceReminders(id, reminders)
      yield* notifyAttendees(id, "event_invited", userId, event.title)
      yield* scheduleReminders(id)
      yield* record({
        action: "event.created",
        entityId: id,
        entityType: "event",
        projectId: cal.projectId,
        details: { title: event.title },
      })
      yield* emitEvent("created", calendarId, id, cal.projectId, userId)
      return {
        eventId: id,
        calendarId,
        title: event.title,
        occurrenceStart: event.startsAt,
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        allDay: event.allDay,
        timezone: event.timezone,
        rrule: event.rrule,
        isOverride: false,
        location: event.location,
        description: event.description,
        attendees: attendees.map((a) => ({ ...a, response: "needs_action" as const })),
        reminders,
        version: 1,
        createdBy: userId,
        links: [],
      }
    }),
})

/** Notifies the user attendees of a series (not the actor) that it was created or changed. */
const notifyAttendees = (
  seriesId: EventId,
  kind: "event_invited" | "event_changed",
  actorId: UserId,
  title: string,
) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const projectId = yield* projectIdOf(seriesId)
    const attendees = yield* store.listAttendees(seriesId)
    for (const attendee of attendees) {
      if (attendee.principalType !== "user" || attendee.principalId === actorId) continue
      yield* notify({
        userId: attendee.principalId as UserId,
        kind,
        entityId: seriesId,
        projectId,
        actorId,
        payload: { title },
        groupKey: `${kind}:${seriesId}`,
      })
    }
  })

/** Times of a single occurrence after patching; `endsAt` defaults to keep the duration. */
const resolveTimes = (
  base: { startsAt: Date; endsAt: Date },
  patch: { startsAt?: Date; endsAt?: Date },
) => {
  const startsAt = patch.startsAt ?? base.startsAt
  const endsAt =
    patch.endsAt ?? (patch.startsAt ? new Date(startsAt.getTime() + duration(base)) : base.endsAt)
  return { startsAt, endsAt }
}

/** Rejects moving an event to another calendar; moves are not supported yet. */
const checkCalendarUnchanged = (row: EventRow, calendarId: string | undefined) =>
  calendarId === undefined || calendarId === row.calendarId
    ? Effect.void
    : Effect.fail(
        new ValidationError({
          message: "moving events between calendars is not supported",
          field: "calendarId",
        }),
      )

/** Each update helper returns the id of the event row the change landed on. */
const updateSingle = (row: EventRow, patch: S.UpdateEventInput, actorId: UserId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    yield* checkCalendarUnchanged(row, patch.calendarId)
    const { startsAt, endsAt } = resolveTimes(row, patch)
    const timezone = patch.timezone ?? row.timezone
    yield* checkTiming({ startsAt, endsAt, rrule: row.rrule, timezone })
    yield* store.updateEvent(row.id, {
      startsAt,
      endsAt,
      timezone,
      allDay: patch.allDay ?? row.allDay,
      location: patch.location ?? row.location,
      description: patch.description !== undefined ? patch.description : row.description,
    })
    if (patch.title !== undefined) yield* touchEvent(row.id, { title: patch.title })
    else yield* touchEvent(row.id)
    if (patch.attendees !== undefined) yield* replaceAttendees(row.id, patch.attendees)
    if (patch.reminders !== undefined) yield* store.replaceReminders(row.id, patch.reminders)
    yield* scheduleReminders(row.id)
    yield* notifyAttendees(
      row.id,
      "event_changed",
      actorId,
      patch.title ?? (yield* titleOf(row.id)),
    )
    yield* emitEvent(
      "updated",
      row.calendarId as CalendarId,
      row.id,
      yield* projectIdOf(row.id),
      actorId,
    )
    return row.id
  })

/** Edits one occurrence by writing an override row for it. */
const updateThis = (
  series: EventRow,
  occurrence: Date,
  patch: S.UpdateEventInput,
  actorId: UserId,
) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    yield* checkCalendarUnchanged(series, patch.calendarId)
    const existing = yield* findOverride(series.id, occurrence)
    const base = existing ?? {
      startsAt: occurrence,
      endsAt: new Date(occurrence.getTime() + duration(series)),
    }
    const { startsAt, endsAt } = resolveTimes(base, patch)
    const timezone = patch.timezone ?? series.timezone
    yield* checkTiming({ startsAt, endsAt, rrule: null, timezone })
    const allDay = patch.allDay ?? series.allDay
    const location = patch.location ?? series.location
    const description = patch.description !== undefined ? patch.description : series.description
    if (existing) {
      yield* store.updateEvent(existing.id, {
        startsAt,
        endsAt,
        timezone,
        allDay,
        location,
        description,
      })
      yield* touchEvent(existing.id, patch.title !== undefined ? { title: patch.title } : {})
      yield* emitEvent(
        "updated",
        series.calendarId as CalendarId,
        existing.id,
        yield* projectIdOf(existing.id),
        actorId,
      )
      return existing.id
    }
    const id = yield* newId<EventId>()
    yield* insertEvent({
      id,
      calendarId: series.calendarId as CalendarId,
      projectId: yield* projectIdOf(series.id),
      title: patch.title ?? (yield* titleOf(series.id)),
      startsAt,
      endsAt,
      allDay,
      timezone,
      rrule: null,
      location,
      description,
      recurrenceParentId: series.id,
      originalStart: occurrence,
    })
    // Invitees see event rows through grants on each row, so the override needs the series' ones.
    yield* store.replaceAttendeeGrants([id], yield* store.listAttendees(series.id))
    yield* emitEvent(
      "updated",
      series.calendarId as CalendarId,
      id,
      yield* projectIdOf(series.id),
      actorId,
    )
    return id
  })

/** Splits the series at `occurrence`: earlier occurrences keep the old series, the rest move to a new one. */
const updateFollowing = (
  series: EventRow,
  occurrence: Date,
  patch: S.UpdateEventInput,
  actorId: UserId,
) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    yield* checkCalendarUnchanged(series, patch.calendarId)
    const startsAt = patch.startsAt ?? occurrence
    const endsAt = patch.endsAt ?? new Date(startsAt.getTime() + duration(series))
    const rrule = patch.rrule !== undefined ? patch.rrule : series.rrule
    const timezone = patch.timezone ?? series.timezone
    yield* checkTiming({ startsAt, endsAt, rrule, timezone })
    const projectId = yield* projectIdOf(series.id)
    const id = yield* newId<EventId>()
    const before = countBefore(timingOf(series), occurrence)
    yield* insertEvent({
      id,
      calendarId: series.calendarId as CalendarId,
      projectId,
      title: patch.title ?? (yield* titleOf(series.id)),
      startsAt,
      endsAt,
      allDay: patch.allDay ?? series.allDay,
      timezone,
      rrule,
      location: patch.location ?? series.location,
      description: patch.description !== undefined ? patch.description : series.description,
      exdates: series.exdates.filter((d) => d.getTime() >= occurrence.getTime()),
    })
    const attendees = patch.attendees ?? (yield* store.listAttendees(series.id))
    yield* replaceAttendees(id, attendees)
    yield* store.copyAttendeeResponses(series.id, id)
    yield* store.replaceReminders(
      id,
      patch.reminders ?? (yield* store.listReminderMinutes(series.id)),
    )
    yield* store.reparentOverrides(series.id, id, occurrence)
    yield* store.replaceAttendeeGrants(yield* store.listChildIds(id), attendees)
    if (before === 0) {
      yield* softDeleteEntity(series.id)
    } else {
      const cut =
        series.rrule !== null && /(^|;)COUNT=/.test(series.rrule)
          ? withCount(series.rrule, before)
          : withUntil(series.rrule ?? "", new Date(occurrence.getTime() - 1))
      yield* store.updateEvent(series.id, {
        rrule: cut,
        exdates: series.exdates.filter((d) => d.getTime() < occurrence.getTime()),
      })
      yield* touchEvent(series.id)
      yield* scheduleReminders(series.id)
    }
    yield* scheduleReminders(id)
    yield* emitEvent("updated", series.calendarId as CalendarId, id, projectId, actorId)
    return id
  })

/** Edits every occurrence: shifts the series by the delta from `occurrence` and replaces fields. */
const updateAll = (
  series: EventRow,
  occurrence: Date,
  patch: S.UpdateEventInput,
  actorId: UserId,
) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    yield* checkCalendarUnchanged(series, patch.calendarId)
    const startDelta = patch.startsAt ? patch.startsAt.getTime() - occurrence.getTime() : 0
    const endDelta = patch.endsAt
      ? patch.endsAt.getTime() - (occurrence.getTime() + duration(series))
      : startDelta
    const startsAt = new Date(series.startsAt.getTime() + startDelta)
    const endsAt = new Date(series.endsAt.getTime() + endDelta)
    const rrule = patch.rrule !== undefined ? patch.rrule : series.rrule
    const timezone = patch.timezone ?? series.timezone
    yield* checkTiming({ startsAt, endsAt, rrule, timezone })
    yield* store.updateEvent(series.id, {
      startsAt,
      endsAt,
      rrule,
      timezone,
      allDay: patch.allDay ?? series.allDay,
      location: patch.location ?? series.location,
      description: patch.description !== undefined ? patch.description : series.description,
      exdates: series.exdates.map((d) => new Date(d.getTime() + startDelta)),
    })
    for (const override of yield* store.listLiveOverrides(series.id)) {
      if (override.originalStart === null) continue
      yield* store.updateEvent(override.id, {
        originalStart: new Date(override.originalStart.getTime() + startDelta),
      })
    }
    if (patch.title !== undefined) yield* touchEvent(series.id, { title: patch.title })
    else yield* touchEvent(series.id)
    if (patch.attendees !== undefined) yield* replaceAttendees(series.id, patch.attendees)
    if (patch.reminders !== undefined) yield* store.replaceReminders(series.id, patch.reminders)
    yield* scheduleReminders(series.id)
    yield* notifyAttendees(
      series.id,
      "event_changed",
      actorId,
      patch.title ?? (yield* titleOf(series.id)),
    )
    yield* emitEvent(
      "updated",
      series.calendarId as CalendarId,
      series.id,
      yield* projectIdOf(series.id),
      actorId,
    )
    return series.id
  })

export const updateEvent = Command.make("event.update", {
  input: Schema.Struct({ eventId: Schema.String, patch: S.UpdateEventInput }),
  output: Schema.Void,
  authorize: (input) => requireOn("event.update", input.eventId as EntityId),
  run: ({ eventId: rawId, patch: rawPatch }) =>
    Effect.gen(function* () {
      const actorId = yield* currentUser("event.update")
      const patch = {
        ...rawPatch,
        ...(rawPatch.description === null || rawPatch.description === undefined
          ? {}
          : { description: yield* cleanRichDoc(rawPatch.description, "description", "doc") }),
        ...(rawPatch.attendees === undefined
          ? {}
          : { attendees: distinctAttendees(rawPatch.attendees) }),
        ...(rawPatch.reminders === undefined
          ? {}
          : { reminders: [...new Set(rawPatch.reminders)] }),
      }
      const eventId = rawId as EventId
      const entityRow = yield* lockEntity(eventId, "event")
      yield* checkVersion(entityRow, patch.version)
      const row = yield* loadEventRow(eventId)
      const series = row.recurrenceParentId ? yield* loadEventRow(row.recurrenceParentId) : row
      yield* checkOccurrence(series, patch.occurrenceStart)
      const seriesProjectId = yield* projectIdOf(series.id)
      yield* writableProject(seriesProjectId)
      if (patch.attendees !== undefined) {
        const store = yield* CalendarStore
        yield* checkAttendees(
          patch.attendees,
          seriesProjectId,
          yield* store.listAttendees(series.id),
        )
      }
      const occurrence = new Date(patch.occurrenceStart ?? row.originalStart ?? row.startsAt)
      const recurring = series.rrule !== null
      // The row the caller edited: an occurrence keeps its own fields; a lone override follows its series.
      const edited = recurring ? row : series
      const before = {
        title: yield* titleOf(edited.id),
        startsAt: recurring ? occurrence : edited.startsAt,
        endsAt: recurring ? new Date(occurrence.getTime() + duration(series)) : edited.endsAt,
        allDay: edited.allDay,
        timezone: edited.timezone,
        rrule: series.rrule,
        location: edited.location,
      }
      let changedId: EventId
      if (!recurring) changedId = yield* updateSingle(series, patch, actorId)
      else if (patch.scope === "this")
        changedId = yield* updateThis(series, occurrence, patch, actorId)
      else if (patch.scope === "following")
        changedId = yield* updateFollowing(series, occurrence, patch, actorId)
      else changedId = yield* updateAll(series, occurrence, patch, actorId)
      yield* record({
        action: "event.updated",
        entityId: changedId,
        entityType: "event",
        projectId: yield* projectIdOf(series.id),
        diff: diff(before, patch, [
          "title",
          "startsAt",
          "endsAt",
          "allDay",
          "timezone",
          "rrule",
          "location",
        ]),
        details: {
          scope: recurring ? patch.scope : "single",
          ...(recurring ? { seriesId: series.id, occurrenceStart: occurrence } : {}),
          ...(patch.description === undefined ? {} : { descriptionChanged: true }),
          ...(patch.attendees === undefined ? {} : { attendeesChanged: true }),
        },
      })
    }),
})

/** Targets an event can be scheduled for: the entity type and the read action gating it. */
const linkTargets = {
  task: { type: "task", read: "task.read" },
  doc: { type: "doc", read: "doc.read" },
  thread: { type: "message", read: "message.read" },
} as const

/** Resolves a link target the actor may read. Missing, deleted, wrong-kind and unreadable targets
 * all fail with the same NotFound, so nothing about invisible items leaks. */
const readableLinkTarget = (kind: S.EventLinkKind, targetId: EntityId) =>
  Effect.gen(function* () {
    const store = yield* CalendarStore
    const authz = yield* Authz
    const target = linkTargets[kind]
    const missing = new NotFound({ entity: "entity", id: targetId })
    const row = yield* store.findLinkTarget(targetId)
    if (row === undefined || row.deletedAt !== null || row.type !== target.type)
      return yield* Effect.fail(missing)
    yield* authz
      .requireOn(target.read, targetId)
      .pipe(Effect.catchTag("NotFound", () => Effect.fail(missing)))
    if (kind === "thread") {
      const message = yield* store.findMessageThreadRoot(targetId)
      if (message?.threadRootId != null)
        return yield* Effect.fail(
          new ValidationError({
            message: "only a thread's root message can be linked",
            field: "targetId",
          }),
        )
    }
    return targetId
  })

/** Targets currently linked to an event series through `scheduled_for` references. */
const scheduledTargets = (seriesId: EventId) =>
  Effect.gen(function* () {
    const references = yield* ReferenceStore
    const rows = yield* references.listTargets(seriesId as EntityId, "scheduled_for")
    return rows.map((row) => row.targetId)
  })

export const linkEvent = Command.make("event.link", {
  input: Schema.Struct({ eventId: Schema.String, ...S.LinkEventInput.fields }),
  output: Schema.Void,
  authorize: (input) => requireOn("event.update", input.eventId as EntityId),
  run: ({ eventId: rawId, kind, targetId: rawTarget }) =>
    Effect.gen(function* () {
      const actorId = yield* currentUser("event.link")
      const row = yield* loadEventRow(rawId as EventId)
      const seriesId = (row.recurrenceParentId ?? row.id) as EventId
      const cal = yield* calendarOf(row.calendarId)
      yield* writableProject(cal.projectId)
      const targetId = yield* readableLinkTarget(kind, rawTarget as EntityId)
      const current = yield* scheduledTargets(seriesId)
      if (current.includes(targetId)) return
      yield* syncReferences(
        seriesId as EntityId,
        "scheduled_for",
        [...current, targetId].map((id) => ({ targetId: id })),
      ).pipe(Effect.orDie)
      yield* record({
        action: "event.linked",
        entityId: seriesId as EntityId,
        entityType: "event",
        projectId: cal.projectId,
        details: { kind, targetId },
      })
      yield* emitEvent("updated", row.calendarId, seriesId, cal.projectId, actorId)
    }),
})

export const unlinkEvent = Command.make("event.unlink", {
  input: Schema.Struct({ eventId: Schema.String, ...S.UnlinkEventInput.fields }),
  output: Schema.Void,
  authorize: (input) => requireOn("event.update", input.eventId as EntityId),
  run: ({ eventId: rawId, kind, targetId: rawTarget }) =>
    Effect.gen(function* () {
      const actorId = yield* currentUser("event.unlink")
      const row = yield* loadEventRow(rawId as EventId)
      const seriesId = (row.recurrenceParentId ?? row.id) as EventId
      const cal = yield* calendarOf(row.calendarId)
      yield* writableProject(cal.projectId)
      const current = yield* scheduledTargets(seriesId)
      const remaining = current.filter((id) => id !== rawTarget)
      if (remaining.length === current.length) return
      // A target the caller cannot read (or could not, before it was deleted) is answered like one
      // that is not linked, so unlinking neither removes it nor reveals that the link exists.
      const authz = yield* Authz
      if (!(yield* authz.couldRead(rawTarget as EntityId))) return
      yield* syncReferences(
        seriesId as EntityId,
        "scheduled_for",
        remaining.map((id) => ({ targetId: id })),
      ).pipe(Effect.orDie)
      yield* record({
        action: "event.unlinked",
        entityId: seriesId as EntityId,
        entityType: "event",
        projectId: cal.projectId,
        details: { kind, targetId: rawTarget },
      })
      yield* emitEvent("updated", row.calendarId, seriesId, cal.projectId, actorId)
    }),
})

export const deleteEvent = Command.make("event.delete", {
  input: Schema.Struct({ eventId: Schema.String, patch: S.DeleteEventInput }),
  output: Schema.Void,
  authorize: (input) => requireOn("event.delete", input.eventId as EntityId),
  run: ({ eventId: rawId, patch }) =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const actorId = yield* currentUser("event.delete")
      const eventId = rawId as EventId
      const entityRow = yield* lockEntity(eventId, "event")
      yield* checkVersion(entityRow, patch.version)
      const row = yield* loadEventRow(eventId)
      const series = row.recurrenceParentId ? yield* loadEventRow(row.recurrenceParentId) : row
      yield* checkOccurrence(series, patch.occurrenceStart)
      const calendarId = series.calendarId as CalendarId
      const projectId = yield* projectIdOf(series.id)
      yield* writableProject(projectId)
      const occurrence = new Date(patch.occurrenceStart ?? row.originalStart ?? row.startsAt)
      if (series.rrule === null) {
        yield* softDeleteEntity(series.id)
      } else if (patch.scope === "this") {
        const existing = yield* findOverride(series.id, occurrence)
        if (existing) yield* softDeleteEntity(existing.id)
        yield* store.updateEvent(series.id, { exdates: [...series.exdates, occurrence] })
        yield* touchEvent(series.id)
        yield* scheduleReminders(series.id)
      } else if (patch.scope === "following") {
        for (const override of yield* store.listLiveOverrides(series.id, occurrence))
          yield* softDeleteEntity(override.id)
        const before = countBefore(timingOf(series), occurrence)
        if (before === 0) {
          yield* softDeleteEntity(series.id)
        } else {
          const cut = /(^|;)COUNT=/.test(series.rrule)
            ? withCount(series.rrule, before)
            : withUntil(series.rrule, new Date(occurrence.getTime() - 1))
          yield* store.updateEvent(series.id, {
            rrule: cut,
            exdates: series.exdates.filter((d) => d.getTime() < occurrence.getTime()),
          })
          yield* touchEvent(series.id)
          yield* scheduleReminders(series.id)
        }
      } else {
        for (const override of yield* store.listLiveOverrides(series.id))
          yield* softDeleteEntity(override.id)
        yield* softDeleteEntity(series.id)
      }
      yield* record({
        action: "event.deleted",
        entityId: series.id,
        entityType: "event",
        projectId,
        details: { scope: patch.scope },
      })
      yield* emitEvent("deleted", calendarId, series.id, projectId, actorId)
    }),
})

export const rsvp = Command.make("event.rsvp", {
  input: Schema.Struct({ eventId: EventIdSchema, response: S.RsvpInput.fields.response }),
  output: Schema.Void,
  // Invitees can see the event through their attendee grant, so a hidden event answers NotFound
  // like a missing one; `run` enforces that the caller is invited.
  authorize: (input) => requireOn("event.read", input.eventId),
  run: ({ eventId, response }) =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const userId = yield* currentUser("event.rsvp")
      const row = yield* loadEventRow(eventId)
      const seriesId = (row.recurrenceParentId ?? row.id) as EventId
      const projectId = yield* projectIdOf(seriesId)
      yield* writableProject(projectId)
      const attendee = yield* store.findUserAttendee(seriesId, userId)
      if (!attendee)
        return yield* Effect.fail(
          new Forbidden({ action: "event.rsvp", message: "only invited attendees can respond" }),
        )
      yield* store.updateAttendeeResponse(seriesId, userId, response)
      yield* record({
        action: "event.rsvp_changed",
        entityId: seriesId,
        entityType: "event",
        projectId,
        details: { response },
      })
      yield* emitEvent("rsvp_changed", row.calendarId as CalendarId, seriesId, projectId, userId)
    }),
})

/** Per-import limits: one import runs in one transaction. */
const IMPORT_MAX_EVENTS = 1_000
const IMPORT_MAX_EXDATES = 1_000
const isEventTitle = Schema.is(S.EventInput.fields.title)

/** A date Postgres stores and the calendar can expand: a valid instant in years 1 to 9999. */
const isStorableDate = (date: Date) => {
  const year = date.getUTCFullYear()
  return Number.isFinite(year) && year >= 1 && year <= 9999
}

const refuse = (message: string) => Effect.fail(new ValidationError({ message, field: "ics" }))

/** Refuses an import above the limits, or holding an event that `createEvent` would refuse. */
const checkImport = (items: ReadonlyArray<ParsedEvent>) => {
  if (items.length > IMPORT_MAX_EVENTS)
    return refuse(`An import may hold at most ${IMPORT_MAX_EVENTS} events`)
  for (const item of items) {
    if (!isEventTitle(item.title)) return refuse("Every event needs a title of 1 to 300 characters")
    if (item.exdates.length > IMPORT_MAX_EXDATES)
      return refuse(`An event may exclude at most ${IMPORT_MAX_EXDATES} dates`)
    const dates = [item.startsAt, item.endsAt, ...item.exdates]
    if (item.recurrenceId !== null) dates.push(item.recurrenceId)
    if (!dates.every(isStorableDate)) return refuse("The file holds an invalid date")
  }
  return Effect.void
}

export const importIcs = Command.make("calendar.import", {
  input: S.ImportInput,
  output: S.ImportResult,
  authorize: (input) => requireOn("event.create", input.calendarId as EntityId),
  run: ({ calendarId: rawId, ics }) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("calendar.import")
      const calendarId = rawId as CalendarId
      const cal = yield* calendarOf(calendarId)
      yield* writableProject(cal.projectId)
      const items = parseIcs(ics)
      yield* checkImport(items)
      const seriesByUid = new Map<string, EventId>()
      for (const item of items) {
        if (item.recurrenceId !== null) continue
        yield* checkTiming({
          startsAt: item.startsAt,
          endsAt: item.endsAt,
          rrule: item.rrule,
          timezone: item.timezone,
        })
        const id = yield* newId<EventId>()
        if (!seriesByUid.has(item.uid)) seriesByUid.set(item.uid, id)
        yield* insertEvent({
          id,
          calendarId,
          projectId: cal.projectId,
          title: item.title,
          startsAt: item.startsAt,
          endsAt: item.endsAt,
          allDay: item.allDay,
          timezone: item.timezone,
          rrule: item.rrule,
          location: item.location,
          description: null,
          exdates: item.exdates,
        })
      }
      for (const item of items) {
        const originalStart = item.recurrenceId
        if (originalStart === null) continue
        yield* checkTiming({
          startsAt: item.startsAt,
          endsAt: item.endsAt,
          rrule: null,
          timezone: item.timezone,
        })
        // An override whose series is missing from the file is kept as a standalone event.
        const parentId = seriesByUid.get(item.uid)
        yield* insertEvent({
          id: yield* newId<EventId>(),
          calendarId,
          projectId: cal.projectId,
          title: item.title,
          startsAt: item.startsAt,
          endsAt: item.endsAt,
          allDay: item.allDay,
          timezone: item.timezone,
          rrule: null,
          location: item.location,
          description: null,
          exdates: [],
          ...(parentId === undefined ? {} : { recurrenceParentId: parentId, originalStart }),
        })
      }
      yield* record({
        action: "calendar.imported",
        entityId: calendarId,
        entityType: "calendar",
        projectId: cal.projectId,
        details: { imported: items.length },
      })
      yield* emitCalendar("updated", calendarId, cal.projectId, userId)
      return { imported: items.length }
    }),
})

/**
 * Issues a new feed token for the caller; the previous token stops working. The output holds the
 * token, so it is never stored for idempotent replay: a retry issues another token instead.
 */
export const regenerateIcalFeed = Command.make("ical.regenerate", {
  input: Schema.Struct({}),
  output: S.IcalFeed,
  idempotent: false,
  authorize: () => Effect.void,
  run: () =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const userId = yield* currentUser("ical.regenerate")
      const token = randomBytes(32).toString("base64url")
      const hash = createHash("sha256").update(token).digest("hex")
      const updated = yield* store.updateIcalTokenHash(userId, hash)
      if (!updated) return yield* Effect.fail(new NotFound({ entity: "user", id: userId }))
      return { url: `/ical/${token}.ics` }
    }),
})

/** Turns the caller's feed off: its link answers 404 until a new one is generated. */
export const disableIcalFeed = Command.make("ical.disable", {
  input: Schema.Struct({}),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: () =>
    Effect.gen(function* () {
      const store = yield* CalendarStore
      const userId = yield* currentUser("ical.disable")
      const updated = yield* store.updateIcalTokenHash(userId, null)
      if (!updated) return yield* Effect.fail(new NotFound({ entity: "user", id: userId }))
    }),
})
