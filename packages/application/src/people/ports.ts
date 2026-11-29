/**
 * Persistence ports for people: ownership, member deletion (reassignment and anonymisation) and
 * the personal data export.
 */
import type { Actor } from "@audit/domain/actor"
import type { CalendarId, EventId, TaskId, UserId } from "@audit/domain/ids"
import type { PersonalExport } from "@audit/domain/people/schema"
import type { WorkspaceRole } from "@audit/domain/roles"
import { Context, type Effect } from "effect"

export interface LockedMember {
  readonly role: WorkspaceRole
  readonly deactivatedAt: Date | null
}

export interface PeopleStoreShape {
  /**
   * The member's role and deactivation, or `undefined` when they are not a member. Must run inside
   * `Transactions.withTransaction`; takes `FOR UPDATE`.
   */
  readonly lockMember: (userId: UserId) => Effect.Effect<LockedMember | undefined>
  /**
   * The workspace owner, or `undefined` when there is none. Must run inside
   * `Transactions.withTransaction`; takes `FOR UPDATE`.
   */
  readonly lockOwner: () => Effect.Effect<UserId | undefined>
  readonly updateMemberRole: (userId: UserId, role: WorkspaceRole) => Effect.Effect<void>
  /** Live tasks assigned to the person whose column is neither done nor canceled. */
  readonly listOpenAssignedTasks: (userId: UserId) => Effect.Effect<ReadonlyArray<TaskId>>
  /** Assigns `userId` to each task; existing assignments are kept. */
  readonly insertTaskAssignees: (
    taskIds: ReadonlyArray<TaskId>,
    userId: UserId,
  ) => Effect.Effect<void>
  /** Calendars the person owns (deleted ones included). */
  readonly listOwnedCalendars: (userId: UserId) => Effect.Effect<ReadonlyArray<CalendarId>>
  /** Events of the given calendars (deleted ones included). */
  readonly listCalendarEvents: (
    calendarIds: ReadonlyArray<CalendarId>,
  ) => Effect.Effect<ReadonlyArray<EventId>>
  /**
   * Deletes the person's personal state: sessions, accounts, passkeys, 2FA, verifications,
   * notifications and their settings, push subscriptions, saved filters, recent items, watches,
   * thread follows, saved messages, reactions, channel memberships, their assignments on
   * `reassignedTaskIds`, project leads, event invitations, access grants, AI conversations (with
   * their messages), proposals and preferences, team and workspace memberships. Files they
   * uploaded stay, with no uploader.
   */
  readonly deletePersonalState: (
    userId: UserId,
    reassignedTaskIds: ReadonlyArray<TaskId>,
  ) => Effect.Effect<void>
  /** Replaces the account and profile with the "Deleted member" placeholder, deactivated and deleted at `deletedAt`. */
  readonly anonymiseUser: (userId: UserId, deletedAt: Date) => Effect.Effect<void>
}

export class PeopleStore extends Context.Service<PeopleStore, PeopleStoreShape>()(
  "@audit/application/PeopleStore",
) {}

type ExportProfile = PersonalExport["profile"]
type ExportTask = PersonalExport["tasks"][number]

/** A task the person created or is assigned to; `createdBy` is the creator. */
export interface ExportTaskRow extends Omit<ExportTask, "createdByMe"> {
  readonly createdBy: string | null
}

export interface PeopleReadsShape {
  /** Account, profile and membership of a workspace member, or `undefined`. */
  readonly findExportProfile: (
    userId: UserId,
  ) => Effect.Effect<Omit<ExportProfile, "userId"> | undefined>
  readonly listNotificationPrefs: (
    userId: UserId,
  ) => Effect.Effect<PersonalExport["notificationPrefs"]>
  /** Live tasks `viewer` can see that `userId` created or is assigned to, oldest first. */
  readonly listExportTasks: (
    viewer: Actor,
    userId: UserId,
  ) => Effect.Effect<ReadonlyArray<ExportTaskRow>>
  /** Live comments `viewer` can see that `userId` wrote, oldest first. */
  readonly listExportComments: (
    viewer: Actor,
    userId: UserId,
  ) => Effect.Effect<PersonalExport["comments"]>
  /** Live messages `viewer` can see that `userId` wrote, oldest first. */
  readonly listExportMessages: (
    viewer: Actor,
    userId: UserId,
  ) => Effect.Effect<PersonalExport["messages"]>
  /** Live events `viewer` can see that `userId` created, oldest first. */
  readonly listExportEvents: (
    viewer: Actor,
    userId: UserId,
  ) => Effect.Effect<PersonalExport["events"]>
  /** Live docs `viewer` can see that `userId` created, oldest first. */
  readonly listExportDocs: (viewer: Actor, userId: UserId) => Effect.Effect<PersonalExport["docs"]>
  /** Live files `viewer` can see that `userId` uploaded, oldest first. */
  readonly listExportFiles: (
    viewer: Actor,
    userId: UserId,
  ) => Effect.Effect<PersonalExport["files"]>
  /** The person's AI conversations with their messages, both oldest first. */
  readonly listExportAiConversations: (
    userId: UserId,
  ) => Effect.Effect<PersonalExport["aiConversations"]>
  /** Trail entries the person made, in trail order. */
  readonly listUserTrail: (userId: UserId) => Effect.Effect<PersonalExport["trail"]>
}

export class PeopleReads extends Context.Service<PeopleReads, PeopleReadsShape>()(
  "@audit/application/PeopleReads",
) {}
