/**
 * Calendar persistence ports: `CalendarStore` for commands and reminder jobs, `CalendarReads` for
 * the calendar list, the occurrence expansion and the iCal feed.
 */
import type { AttendeeInput, Attendee, ResponseStatus } from "@audit/domain/calendar/schema"
import type { EntityType } from "@audit/domain/entity"
import type { CalendarId, EntityId, EventId, ProjectId, TeamId, UserId } from "@audit/domain/ids"
import type { ResourceRole } from "@audit/domain/roles"
import { Context, type Effect } from "effect"

/** An `events` row: a series, a single event or an override of one occurrence. */
export interface EventRow {
  readonly id: EventId
  readonly calendarId: CalendarId
  readonly startsAt: Date
  readonly endsAt: Date
  readonly allDay: boolean
  readonly timezone: string
  readonly rrule: string | null
  readonly exdates: ReadonlyArray<Date>
  readonly recurrenceParentId: EventId | null
  readonly originalStart: Date | null
  readonly location: string
  readonly description: Record<string, unknown> | null
}

/** A `calendars` row. */
export interface CalendarRow {
  readonly id: CalendarId
  readonly projectId: ProjectId | null
  readonly ownerUserId: UserId | null
  readonly teamId: TeamId | null
  readonly name: string
  readonly color: string
}

/** A calendar with its entity version. */
export interface CalendarWithVersion extends CalendarRow {
  readonly version: number
}

export interface NewCalendar {
  readonly id: CalendarId
  readonly ownerUserId: UserId | null
  readonly teamId: TeamId | null
  readonly projectId: ProjectId | null
  readonly name: string
  readonly color: string
}

export interface CalendarPatch {
  readonly name?: string
  readonly color?: string
}

/** An `events` row to insert; its entity is created separately. */
export interface NewEvent {
  readonly id: EventId
  readonly calendarId: CalendarId
  readonly startsAt: Date
  readonly endsAt: Date
  readonly allDay: boolean
  readonly timezone: string
  readonly rrule: string | null
  readonly exdates: ReadonlyArray<Date>
  readonly recurrenceParentId: EventId | null
  readonly originalStart: Date | null
  readonly location: string
  readonly description: unknown
}

/** The `events` columns an update sets; absent fields keep their value. */
export interface EventPatch {
  readonly startsAt?: Date
  readonly endsAt?: Date
  readonly allDay?: boolean
  readonly timezone?: string
  readonly rrule?: string | null
  readonly exdates?: ReadonlyArray<Date>
  readonly originalStart?: Date
  readonly location?: string
  readonly description?: unknown
}

/** The entity row fields of an event that commands and reminders read. */
export interface EventEntity {
  readonly title: string
  readonly projectId: ProjectId | null
}

/** The stored description and location an event's search text is derived from. */
export interface EventText {
  readonly description: unknown
  readonly location: string
}

/** Type and deletion state of an entity an event may link to. */
export interface LinkTargetEntity {
  readonly type: EntityType
  readonly deletedAt: Date | null
}

/** An `access_entries` row granting a principal a role on a resource. */
export interface AccessGrant {
  readonly resourceId: EntityId
  readonly principalType: "user" | "team"
  readonly principalId: string
  readonly role: ResourceRole
  readonly grantedBy: UserId
}

export interface CalendarStoreShape {
  /** The live event row `id`, or `undefined` when it or its entity is gone. */
  readonly findLiveEvent: (id: EventId) => Effect.Effect<EventRow | undefined>
  /** Live overrides of a series, optionally only those whose original start is at or after `from`. */
  readonly listLiveOverrides: (
    seriesId: EventId,
    from?: Date,
  ) => Effect.Effect<ReadonlyArray<EventRow>>
  /** Ids of every override row of a series, soft-deleted included. */
  readonly listChildIds: (seriesId: EventId) => Effect.Effect<ReadonlyArray<EventId>>
  /** Title and project of an event's entity row. */
  readonly findEventEntity: (id: EventId) => Effect.Effect<EventEntity | undefined>
  readonly findEventText: (id: EventId) => Effect.Effect<EventText | undefined>
  readonly insertEvent: (event: NewEvent) => Effect.Effect<void>
  readonly updateEvent: (id: EventId, patch: EventPatch) => Effect.Effect<void>
  /** Moves the overrides of `fromSeriesId` whose original start is at or after `from` to `toSeriesId`. */
  readonly reparentOverrides: (
    fromSeriesId: EventId,
    toSeriesId: EventId,
    from: Date,
  ) => Effect.Effect<void>

  readonly listAttendees: (seriesId: EventId) => Effect.Effect<ReadonlyArray<AttendeeInput>>
  /** Sets the attendee rows of a series: removes the ones not listed, adds the new ones as
   * `needs_action` and keeps the response of the ones already invited. */
  readonly replaceAttendees: (
    seriesId: EventId,
    attendees: ReadonlyArray<AttendeeInput>,
  ) => Effect.Effect<void>
  /** Copies the responses of `fromSeriesId`'s attendees to the same attendees of `toSeriesId`. */
  readonly copyAttendeeResponses: (
    fromSeriesId: EventId,
    toSeriesId: EventId,
  ) => Effect.Effect<void>
  /** Replaces the access entries of `rowIds` with viewer grants for `attendees`. */
  readonly replaceAttendeeGrants: (
    rowIds: ReadonlyArray<EventId>,
    attendees: ReadonlyArray<AttendeeInput>,
  ) => Effect.Effect<void>
  /** The user attendee `userId` of a series, or `undefined` when not invited. */
  readonly findUserAttendee: (
    seriesId: EventId,
    userId: UserId,
  ) => Effect.Effect<{ readonly principalId: string } | undefined>
  readonly updateAttendeeResponse: (
    seriesId: EventId,
    userId: UserId,
    response: ResponseStatus,
  ) => Effect.Effect<void>
  /** Principal ids of the user attendees of a series. */
  readonly listUserAttendeeIds: (seriesId: EventId) => Effect.Effect<ReadonlyArray<string>>

  /** Reminder offsets of a series, in minutes before each occurrence. */
  readonly listReminderMinutes: (seriesId: EventId) => Effect.Effect<ReadonlyArray<number>>
  /** The reminder offset `minutesBefore` of a series, or `undefined` when it was removed. */
  readonly findReminder: (
    seriesId: EventId,
    minutesBefore: number,
  ) => Effect.Effect<number | undefined>
  readonly replaceReminders: (
    seriesId: EventId,
    minutes: ReadonlyArray<number>,
  ) => Effect.Effect<void>
  /** Whether `userId` already has a notification in `groupKey`. */
  readonly hasNotification: (userId: UserId, groupKey: string) => Effect.Effect<boolean>

  /** The calendar `id` with its entity version, soft-deleted included. */
  readonly findCalendar: (id: CalendarId) => Effect.Effect<CalendarWithVersion | undefined>
  /** The project of the live calendar `id`, or `undefined` when it is gone. */
  readonly findLiveCalendar: (
    id: CalendarId,
  ) => Effect.Effect<{ readonly projectId: ProjectId | null } | undefined>
  readonly insertCalendar: (calendar: NewCalendar) => Effect.Effect<void>
  readonly updateCalendar: (id: CalendarId, patch: CalendarPatch) => Effect.Effect<void>
  /**
   * Soft-deletes the calendar and every live event row in it (series, single events and
   * overrides), all stamped `at`, and bumps their versions.
   */
  readonly softDeleteCalendar: (id: CalendarId, at: Date) => Effect.Effect<void>
  readonly insertAccessGrant: (grant: AccessGrant) => Effect.Effect<void>

  /** Type and deletion state of a link target entity, or `undefined` when it does not exist. */
  readonly findLinkTarget: (id: EntityId) => Effect.Effect<LinkTargetEntity | undefined>
  /** The thread root of message `id`, or `undefined` when the message does not exist. */
  readonly findMessageThreadRoot: (
    id: EntityId,
  ) => Effect.Effect<{ readonly threadRootId: string | null } | undefined>

  /** Sets the user's iCal feed token hash, `null` turning the feed off; `false` when the user has
   * no profile. */
  readonly updateIcalTokenHash: (userId: UserId, hash: string | null) => Effect.Effect<boolean>
}

/** Writes and command-side reads of calendars, events, attendees and reminders. */
export class CalendarStore extends Context.Service<CalendarStore, CalendarStoreShape>()(
  "@audit/application/CalendarStore",
) {}

/** A live event `viewer` can see, with its entity fields. */
export interface VisibleEvent {
  readonly ev: EventRow
  readonly title: string
  readonly version: number
  readonly createdBy: UserId | null
}

/** An attendee row of a series. */
export interface SeriesAttendee extends Attendee {
  readonly eventId: string
}

/** A reminder row of a series. */
export interface SeriesReminder {
  readonly eventId: string
  readonly minutesBefore: number
}

/** A `scheduled_for` reference from a series. */
export interface ScheduledLink {
  readonly sourceId: string
  readonly targetId: string
}

/** A link target entity. */
export interface LinkTargetRow {
  readonly id: string
  readonly type: EntityType
  readonly title: string
  readonly deletedAt: Date | null
}

export interface CalendarReadsShape {
  /** Live calendars `viewer` can see, with their entity version. */
  readonly listVisibleCalendars: (
    viewer: UserId,
  ) => Effect.Effect<ReadonlyArray<CalendarWithVersion>>
  /** Live event rows (series, single events and overrides) `viewer` can see. */
  readonly listVisibleEvents: (viewer: UserId) => Effect.Effect<ReadonlyArray<VisibleEvent>>
  readonly listAttendeesOf: (
    seriesIds: ReadonlyArray<EventId>,
  ) => Effect.Effect<ReadonlyArray<SeriesAttendee>>
  readonly listRemindersOf: (
    seriesIds: ReadonlyArray<EventId>,
  ) => Effect.Effect<ReadonlyArray<SeriesReminder>>
  /** `scheduled_for` references from the given series. */
  readonly listScheduledLinks: (
    seriesIds: ReadonlyArray<EventId>,
  ) => Effect.Effect<ReadonlyArray<ScheduledLink>>
  readonly listLinkTargets: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<LinkTargetRow>>
  /** The ids among `ids` that `viewer` can see. */
  readonly listVisibleIds: (
    viewer: UserId,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>>
  /** The user whose iCal feed token hashes to `hash`, or `undefined`. */
  readonly findUserByIcalTokenHash: (hash: string) => Effect.Effect<UserId | undefined>
}

/** Calendar read models for the API, the AI tools and the iCal feed. */
export class CalendarReads extends Context.Service<CalendarReads, CalendarReadsShape>()(
  "@audit/application/CalendarReads",
) {}
