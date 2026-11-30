/**
 * Calendars, events, attendees and reminders over Postgres. Drizzle rows carry plain strings for
 * ids; `eventRow` and `calendarRow` brand the ids the calendar use cases expect.
 */
import {
  CalendarReads,
  type CalendarRow,
  CalendarStore,
  type EventRow,
} from "@audit/application/calendar/ports"
import {
  accessEntries,
  calendars,
  entities,
  eventAttendees,
  eventReminders,
  events,
  messages,
  notifications,
  references,
  userProfiles,
} from "@audit/db/schema"
import type * as S from "@audit/domain/calendar/schema"
import type { CalendarId, EventId, ProjectId, TeamId, UserId } from "@audit/domain/ids"
import { and, eq, gte, inArray, isNull, ne, notInArray, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibleTo } from "./access.ts"

type EventDbRow = typeof events.$inferSelect
type CalendarDbRow = typeof calendars.$inferSelect

const eventRow = (row: EventDbRow): EventRow => ({
  ...row,
  id: row.id as EventId,
  calendarId: row.calendarId as CalendarId,
  recurrenceParentId: row.recurrenceParentId as EventId | null,
})

const calendarRow = (row: CalendarDbRow): CalendarRow => ({
  ...row,
  id: row.id as CalendarId,
  projectId: row.projectId as ProjectId | null,
  ownerUserId: row.ownerUserId as UserId | null,
  teamId: row.teamId as TeamId | null,
})

export const CalendarStoreLive = Layer.effect(
  CalendarStore,
  Effect.gen(function* () {
    const db = yield* Db
    return CalendarStore.of({
      findLiveEvent: (id) =>
        db
          .select({ event: events })
          .from(events)
          .innerJoin(entities, eq(entities.id, events.id))
          .where(and(eq(events.id, id), isNull(entities.deletedAt)))
          .limit(1)
          .pipe(
            Effect.map(([row]) => (row ? eventRow(row.event) : undefined)),
            Effect.orDie,
          ),

      listLiveOverrides: (seriesId, from) =>
        db
          .select({ event: events })
          .from(events)
          .innerJoin(entities, eq(entities.id, events.id))
          .where(
            and(
              eq(events.recurrenceParentId, seriesId),
              isNull(entities.deletedAt),
              from ? gte(events.originalStart, from) : undefined,
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((r) => eventRow(r.event))),
            Effect.orDie,
          ),

      listChildIds: (seriesId) =>
        db
          .select({ id: events.id })
          .from(events)
          .where(eq(events.recurrenceParentId, seriesId))
          .pipe(
            Effect.map((rows) => rows.map((r) => r.id as EventId)),
            Effect.orDie,
          ),

      findEventEntity: (id) =>
        db
          .select({ title: entities.title, projectId: entities.projectId })
          .from(entities)
          .where(eq(entities.id, id))
          .limit(1)
          .pipe(
            Effect.map(([row]) =>
              row ? { title: row.title, projectId: row.projectId as ProjectId | null } : undefined,
            ),
            Effect.orDie,
          ),

      findEventText: (id) =>
        db
          .select({ description: events.description, location: events.location })
          .from(events)
          .where(eq(events.id, id))
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),

      insertEvent: (input) =>
        db
          .insert(events)
          .values({
            id: input.id,
            calendarId: input.calendarId,
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            allDay: input.allDay,
            timezone: input.timezone,
            rrule: input.rrule,
            exdates: [...input.exdates],
            recurrenceParentId: input.recurrenceParentId,
            originalStart: input.originalStart,
            location: input.location,
            description: input.description as never,
          })
          .pipe(Effect.asVoid, Effect.orDie),

      updateEvent: (id, { exdates, description, ...rest }) =>
        db
          .update(events)
          .set({
            ...rest,
            ...(exdates === undefined ? {} : { exdates: [...exdates] }),
            ...(description === undefined ? {} : { description: description as never }),
          })
          .where(eq(events.id, id))
          .pipe(Effect.asVoid, Effect.orDie),

      reparentOverrides: (fromSeriesId, toSeriesId, from) =>
        db
          .update(events)
          .set({ recurrenceParentId: toSeriesId })
          .where(and(eq(events.recurrenceParentId, fromSeriesId), gte(events.originalStart, from)))
          .pipe(Effect.asVoid, Effect.orDie),

      listAttendees: (seriesId) =>
        db
          .select({
            principalType: eventAttendees.principalType,
            principalId: eventAttendees.principalId,
          })
          .from(eventAttendees)
          .where(eq(eventAttendees.eventId, seriesId))
          .pipe(
            Effect.map((rows) => rows as ReadonlyArray<S.AttendeeInput>),
            Effect.orDie,
          ),

      replaceAttendees: (seriesId, attendees) =>
        Effect.gen(function* () {
          const keep = attendees.map((a) => `${a.principalType}:${a.principalId}`)
          yield* db
            .delete(eventAttendees)
            .where(
              and(
                eq(eventAttendees.eventId, seriesId),
                keep.length === 0
                  ? undefined
                  : notInArray(
                      sql`${eventAttendees.principalType} || ':' || ${eventAttendees.principalId}`,
                      keep,
                    ),
              ),
            )
          if (attendees.length > 0)
            yield* db
              .insert(eventAttendees)
              .values(
                attendees.map((a) => ({
                  eventId: seriesId,
                  principalType: a.principalType,
                  principalId: a.principalId,
                })),
              )
              .onConflictDoNothing()
        }).pipe(Effect.orDie),

      copyAttendeeResponses: (fromSeriesId, toSeriesId) =>
        Effect.gen(function* () {
          const answered = yield* db
            .select()
            .from(eventAttendees)
            .where(
              and(
                eq(eventAttendees.eventId, fromSeriesId),
                ne(eventAttendees.response, "needs_action"),
              ),
            )
          for (const row of answered)
            yield* db
              .update(eventAttendees)
              .set({ response: row.response })
              .where(
                and(
                  eq(eventAttendees.eventId, toSeriesId),
                  eq(eventAttendees.principalType, row.principalType),
                  eq(eventAttendees.principalId, row.principalId),
                ),
              )
        }).pipe(Effect.orDie),

      replaceAttendeeGrants: (rowIds, attendees) =>
        Effect.gen(function* () {
          if (rowIds.length === 0) return
          yield* db.delete(accessEntries).where(inArray(accessEntries.resourceId, [...rowIds]))
          if (attendees.length === 0) return
          yield* db.insert(accessEntries).values(
            rowIds.flatMap((resourceId) =>
              attendees.map((a) => ({
                resourceId,
                principalType: a.principalType,
                principalId: a.principalId,
                role: "viewer" as const,
              })),
            ),
          )
        }).pipe(Effect.orDie),

      findUserAttendee: (seriesId, userId) =>
        db
          .select({ principalId: eventAttendees.principalId })
          .from(eventAttendees)
          .where(
            and(
              eq(eventAttendees.eventId, seriesId),
              eq(eventAttendees.principalType, "user"),
              eq(eventAttendees.principalId, userId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),

      updateAttendeeResponse: (seriesId, userId, response) =>
        db
          .update(eventAttendees)
          .set({ response })
          .where(
            and(
              eq(eventAttendees.eventId, seriesId),
              eq(eventAttendees.principalType, "user"),
              eq(eventAttendees.principalId, userId),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),

      listUserAttendeeIds: (seriesId) =>
        db
          .select({ principalId: eventAttendees.principalId })
          .from(eventAttendees)
          .where(
            and(eq(eventAttendees.eventId, seriesId), eq(eventAttendees.principalType, "user")),
          )
          .pipe(
            Effect.map((rows) => rows.map((r) => r.principalId)),
            Effect.orDie,
          ),

      listReminderMinutes: (seriesId) =>
        db
          .select({ minutesBefore: eventReminders.minutesBefore })
          .from(eventReminders)
          .where(eq(eventReminders.eventId, seriesId))
          .pipe(
            Effect.map((rows) => rows.map((r) => r.minutesBefore)),
            Effect.orDie,
          ),

      findReminder: (seriesId, minutesBefore) =>
        db
          .select({ minutesBefore: eventReminders.minutesBefore })
          .from(eventReminders)
          .where(
            and(
              eq(eventReminders.eventId, seriesId),
              eq(eventReminders.minutesBefore, minutesBefore),
            ),
          )
          .limit(1)
          .pipe(
            Effect.map(([row]) => row?.minutesBefore),
            Effect.orDie,
          ),

      replaceReminders: (seriesId, minutes) =>
        Effect.gen(function* () {
          yield* db.delete(eventReminders).where(eq(eventReminders.eventId, seriesId))
          if (minutes.length > 0)
            yield* db
              .insert(eventReminders)
              .values(minutes.map((minutesBefore) => ({ eventId: seriesId, minutesBefore })))
        }).pipe(Effect.orDie),

      hasNotification: (userId, groupKey) =>
        db
          .select({ id: notifications.id })
          .from(notifications)
          .where(and(eq(notifications.userId, userId), eq(notifications.groupKey, groupKey)))
          .limit(1)
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),

      findCalendar: (id) =>
        db
          .select({ cal: calendars, version: entities.version })
          .from(calendars)
          .innerJoin(entities, eq(entities.id, calendars.id))
          .where(eq(calendars.id, id))
          .limit(1)
          .pipe(
            Effect.map(([row]) =>
              row ? { ...calendarRow(row.cal), version: row.version } : undefined,
            ),
            Effect.orDie,
          ),

      findLiveCalendar: (id) =>
        db
          .select({ projectId: calendars.projectId })
          .from(calendars)
          .innerJoin(entities, eq(entities.id, calendars.id))
          .where(and(eq(calendars.id, id), isNull(entities.deletedAt)))
          .limit(1)
          .pipe(
            Effect.map(([row]) =>
              row ? { projectId: row.projectId as ProjectId | null } : undefined,
            ),
            Effect.orDie,
          ),

      insertCalendar: (calendar) =>
        db.insert(calendars).values(calendar).pipe(Effect.asVoid, Effect.orDie),

      updateCalendar: (id, patch) =>
        db
          .update(calendars)
          .set({
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.color !== undefined ? { color: patch.color } : {}),
          })
          .where(eq(calendars.id, id))
          .pipe(Effect.asVoid, Effect.orDie),

      softDeleteCalendar: (id, at) =>
        db
          .update(entities)
          .set({ deletedAt: at, updatedAt: at, version: sql`${entities.version} + 1` })
          .where(
            sql`(${entities.id} = ${id} or ${entities.id} in (select id from events where calendar_id = ${id})) and ${entities.deletedAt} is null`,
          )
          .pipe(Effect.asVoid, Effect.orDie),

      insertAccessGrant: (grant) =>
        db
          .insert(accessEntries)
          .values({ ...grant, principalRole: null })
          .pipe(Effect.asVoid, Effect.orDie),

      findLinkTarget: (id) =>
        db
          .select({ type: entities.type, deletedAt: entities.deletedAt })
          .from(entities)
          .where(eq(entities.id, id))
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),

      findMessageThreadRoot: (id) =>
        db
          .select({ threadRootId: messages.threadRootId })
          .from(messages)
          .where(eq(messages.id, id))
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),

      updateIcalTokenHash: (userId, hash) =>
        db
          .update(userProfiles)
          .set({ icalTokenHash: hash })
          .where(eq(userProfiles.userId, userId))
          .returning({ userId: userProfiles.userId })
          .pipe(
            Effect.map((updated) => updated.length > 0),
            Effect.orDie,
          ),
    })
  }),
)

export const CalendarReadsLive = Layer.effect(
  CalendarReads,
  Effect.gen(function* () {
    const db = yield* Db

    return CalendarReads.of({
      listVisibleCalendars: (viewer) =>
        db
          .select({ cal: calendars, version: entities.version })
          .from(calendars)
          .innerJoin(entities, eq(entities.id, calendars.id))
          .where(and(isNull(entities.deletedAt), visibleTo(viewer, sql`${calendars.id}`)))
          .pipe(
            Effect.map((rows) => rows.map((r) => ({ ...calendarRow(r.cal), version: r.version }))),
            Effect.orDie,
          ),

      listVisibleEvents: (viewer) =>
        db
          .select({
            ev: events,
            title: entities.title,
            version: entities.version,
            createdBy: entities.createdBy,
          })
          .from(events)
          .innerJoin(entities, eq(entities.id, events.id))
          .where(and(isNull(entities.deletedAt), visibleTo(viewer, sql`${events.id}`)))
          .pipe(
            Effect.map((rows) =>
              rows.map((r) => ({
                ...r,
                ev: eventRow(r.ev),
                createdBy: r.createdBy as UserId | null,
              })),
            ),
            Effect.orDie,
          ),

      listAttendeesOf: (seriesIds) =>
        seriesIds.length === 0
          ? Effect.succeed([])
          : db
              .select({
                eventId: eventAttendees.eventId,
                principalType: eventAttendees.principalType,
                principalId: eventAttendees.principalId,
                response: eventAttendees.response,
              })
              .from(eventAttendees)
              .where(inArray(eventAttendees.eventId, [...seriesIds]))
              .pipe(Effect.orDie),

      listRemindersOf: (seriesIds) =>
        seriesIds.length === 0
          ? Effect.succeed([])
          : db
              .select({
                eventId: eventReminders.eventId,
                minutesBefore: eventReminders.minutesBefore,
              })
              .from(eventReminders)
              .where(inArray(eventReminders.eventId, [...seriesIds]))
              .pipe(Effect.orDie),

      listScheduledLinks: (seriesIds) =>
        seriesIds.length === 0
          ? Effect.succeed([])
          : db
              .select({ sourceId: references.sourceId, targetId: references.targetId })
              .from(references)
              .where(
                and(
                  inArray(references.sourceId, [...seriesIds]),
                  eq(references.kind, "scheduled_for"),
                ),
              )
              .pipe(
                // Scheduled links always name their target; only unresolved wikilinks have none.
                Effect.map((rows) =>
                  rows.flatMap(({ sourceId, targetId }) =>
                    targetId === null ? [] : [{ sourceId, targetId }],
                  ),
                ),
                Effect.orDie,
              ),

      listLinkTargets: (ids) =>
        ids.length === 0
          ? Effect.succeed([])
          : db
              .select({
                id: entities.id,
                type: entities.type,
                title: entities.title,
                deletedAt: entities.deletedAt,
              })
              .from(entities)
              .where(inArray(entities.id, [...ids]))
              .pipe(Effect.orDie),

      listVisibleIds: (viewer, ids) =>
        ids.length === 0
          ? Effect.succeed([])
          : db
              .select({ id: entities.id })
              .from(entities)
              .where(and(inArray(entities.id, [...ids]), visibleTo(viewer, sql`${entities.id}`)))
              .pipe(
                Effect.map((rows) => rows.map((r) => r.id)),
                Effect.orDie,
              ),

      findUserByIcalTokenHash: (hash) =>
        db
          .select({ userId: userProfiles.userId })
          .from(userProfiles)
          .where(eq(userProfiles.icalTokenHash, hash))
          .limit(1)
          .pipe(
            Effect.map(([profile]) => profile?.userId as UserId | undefined),
            Effect.orDie,
          ),
    })
  }),
)
