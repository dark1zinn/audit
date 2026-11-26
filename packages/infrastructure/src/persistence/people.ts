/**
 * Postgres adapters for people: ownership, member deletion and the personal data export.
 */
import { PeopleReads, PeopleStore } from "@audit/application/people/ports"
import {
  accessEntries,
  account,
  aiConversations,
  aiMessages,
  aiProposals,
  aiUserPreferences,
  boardColumns,
  calendars,
  channelMembers,
  comments,
  docs,
  entities,
  eventAttendees,
  events,
  files,
  messages,
  notificationPrefs,
  notifications,
  passkey,
  projects,
  pushSubscriptions,
  reactions,
  recentItems,
  savedFilters,
  savedMessages,
  session,
  taskAssignees,
  tasks,
  teamMembers,
  threadFollowers,
  trailEvents,
  twoFactor,
  user,
  userProfiles,
  verification,
  watchers,
  workspaceMembers,
} from "@audit/db/schema"
import type { CalendarId, EventId, TaskId, UserId } from "@audit/domain/ids"
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibilityCondition } from "./authz.ts"

export const PeopleStoreLive = Layer.effect(
  PeopleStore,
  Effect.gen(function* () {
    const db = yield* Db
    return PeopleStore.of({
      lockMember: (userId) =>
        db
          .select({
            role: workspaceMembers.role,
            deactivatedAt: userProfiles.deactivatedAt,
          })
          .from(workspaceMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, workspaceMembers.userId))
          .where(eq(workspaceMembers.userId, userId))
          .for("update")
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      lockOwner: () =>
        db
          .select({ userId: workspaceMembers.userId })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.role, "owner"))
          .for("update")
          .pipe(
            Effect.map((rows) => rows[0]?.userId as UserId | undefined),
            Effect.orDie,
          ),
      updateMemberRole: (userId, role) =>
        db
          .update(workspaceMembers)
          .set({ role })
          .where(eq(workspaceMembers.userId, userId))
          .pipe(Effect.asVoid, Effect.orDie),
      listOpenAssignedTasks: (userId) =>
        db
          .select({ taskId: taskAssignees.taskId })
          .from(taskAssignees)
          .innerJoin(tasks, eq(tasks.id, taskAssignees.taskId))
          .innerJoin(boardColumns, eq(boardColumns.id, tasks.columnId))
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(
            and(
              eq(taskAssignees.userId, userId),
              notInArray(boardColumns.category, ["done", "canceled"]),
              isNull(entities.deletedAt),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.taskId as TaskId)),
            Effect.orDie,
          ),
      insertTaskAssignees: (taskIds, userId) =>
        db
          .insert(taskAssignees)
          .values(taskIds.map((taskId) => ({ taskId, userId })))
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),
      listOwnedCalendars: (userId) =>
        db
          .select({ id: calendars.id })
          .from(calendars)
          .where(eq(calendars.ownerUserId, userId))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as CalendarId)),
            Effect.orDie,
          ),
      listCalendarEvents: (calendarIds) =>
        db
          .select({ id: events.id })
          .from(events)
          .where(inArray(events.calendarId, calendarIds))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as EventId)),
            Effect.orDie,
          ),
      deletePersonalState: (userId, reassignedTaskIds) =>
        Effect.gen(function* () {
          yield* db.delete(session).where(eq(session.userId, userId))
          yield* db.delete(account).where(eq(account.userId, userId))
          yield* db.delete(passkey).where(eq(passkey.userId, userId))
          yield* db.delete(twoFactor).where(eq(twoFactor.userId, userId))
          yield* db.delete(verification).where(eq(verification.value, userId))
          yield* db.delete(notifications).where(eq(notifications.userId, userId))
          yield* db.delete(notificationPrefs).where(eq(notificationPrefs.userId, userId))
          yield* db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))
          yield* db.delete(savedFilters).where(eq(savedFilters.userId, userId))
          yield* db.delete(recentItems).where(eq(recentItems.userId, userId))
          yield* db.delete(watchers).where(eq(watchers.userId, userId))
          yield* db.delete(threadFollowers).where(eq(threadFollowers.userId, userId))
          yield* db.delete(savedMessages).where(eq(savedMessages.userId, userId))
          yield* db.delete(reactions).where(eq(reactions.userId, userId))
          yield* db.delete(channelMembers).where(eq(channelMembers.userId, userId))
          if (reassignedTaskIds.length > 0) {
            yield* db
              .delete(taskAssignees)
              .where(
                and(
                  eq(taskAssignees.userId, userId),
                  inArray(taskAssignees.taskId, reassignedTaskIds),
                ),
              )
          }
          yield* db
            .update(projects)
            .set({ leadUserId: null })
            .where(eq(projects.leadUserId, userId))
          yield* db
            .delete(eventAttendees)
            .where(
              and(eq(eventAttendees.principalType, "user"), eq(eventAttendees.principalId, userId)),
            )
          yield* db
            .delete(accessEntries)
            .where(
              and(eq(accessEntries.principalType, "user"), eq(accessEntries.principalId, userId)),
            )
          // Messages cascade with their conversation.
          yield* db.delete(aiProposals).where(eq(aiProposals.userId, userId))
          yield* db.delete(aiConversations).where(eq(aiConversations.userId, userId))
          yield* db.delete(aiUserPreferences).where(eq(aiUserPreferences.userId, userId))
          yield* db.update(files).set({ uploadedBy: null }).where(eq(files.uploadedBy, userId))
          yield* db.delete(teamMembers).where(eq(teamMembers.userId, userId))
          yield* db.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId))
        }).pipe(Effect.orDie),
      anonymiseUser: (userId, deletedAt) =>
        Effect.gen(function* () {
          yield* db
            .update(user)
            .set({
              name: "Deleted member",
              email: `deleted+${userId}@invalid`,
              image: null,
              emailVerified: false,
              twoFactorEnabled: false,
            })
            .where(eq(user.id, userId))
          yield* db
            .update(userProfiles)
            .set({
              displayName: "Deleted member",
              title: null,
              timezone: "UTC",
              locale: null,
              quietStart: null,
              quietEnd: null,
              avatarFileId: null,
              icalTokenHash: null,
              deactivatedAt: deletedAt,
              deletedAt,
            })
            .where(eq(userProfiles.userId, userId))
        }).pipe(Effect.orDie),
    })
  }),
)

export const PeopleReadsLive = Layer.effect(
  PeopleReads,
  Effect.gen(function* () {
    const db = yield* Db
    return PeopleReads.of({
      findExportProfile: (userId) =>
        db
          .select({
            email: user.email,
            name: user.name,
            createdAt: user.createdAt,
            displayName: userProfiles.displayName,
            title: userProfiles.title,
            timezone: userProfiles.timezone,
            locale: userProfiles.locale,
            role: workspaceMembers.role,
            joinedAt: workspaceMembers.joinedAt,
          })
          .from(user)
          .innerJoin(userProfiles, eq(userProfiles.userId, user.id))
          .innerJoin(workspaceMembers, eq(workspaceMembers.userId, user.id))
          .where(eq(user.id, userId))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      listNotificationPrefs: (userId) =>
        db
          .select({
            kind: notificationPrefs.kind,
            channel: notificationPrefs.channel,
            enabled: notificationPrefs.enabled,
          })
          .from(notificationPrefs)
          .where(eq(notificationPrefs.userId, userId))
          .pipe(Effect.orDie),
      listExportTasks: (viewer, userId) => {
        const assignedToMe = sql<boolean>`exists (select 1 from ${taskAssignees} where ${taskAssignees.taskId} = ${tasks.id} and ${taskAssignees.userId} = ${userId})`
        return db
          .select({
            id: tasks.id,
            key: sql<string>`${projects.key} || '-' || ${tasks.number}`,
            title: entities.title,
            createdBy: entities.createdBy,
            createdAt: entities.createdAt,
            assignedToMe,
          })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(
            and(
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
              or(eq(entities.createdBy, userId), assignedToMe),
            ),
          )
          .orderBy(asc(entities.createdAt))
          .pipe(Effect.orDie)
      },
      listExportComments: (viewer, userId) =>
        db
          .select({
            id: comments.id,
            targetId: comments.targetId,
            bodyText: comments.bodyText,
            createdAt: entities.createdAt,
            editedAt: comments.editedAt,
          })
          .from(comments)
          .innerJoin(entities, eq(entities.id, comments.id))
          .where(
            and(
              eq(comments.authorId, userId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .orderBy(asc(entities.createdAt))
          .pipe(Effect.orDie),
      listExportMessages: (viewer, userId) =>
        db
          .select({
            id: messages.id,
            channelId: messages.channelId,
            bodyText: messages.bodyText,
            createdAt: entities.createdAt,
            editedAt: messages.editedAt,
          })
          .from(messages)
          .innerJoin(entities, eq(entities.id, messages.id))
          .where(
            and(
              eq(messages.authorId, userId),
              isNull(messages.deletedAt),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .orderBy(asc(entities.createdAt))
          .pipe(Effect.orDie),
      listExportEvents: (viewer, userId) =>
        db
          .select({
            id: events.id,
            calendarId: events.calendarId,
            title: entities.title,
            startsAt: events.startsAt,
            endsAt: events.endsAt,
            allDay: events.allDay,
            timezone: events.timezone,
            location: events.location,
            description: events.description,
            createdAt: entities.createdAt,
          })
          .from(events)
          .innerJoin(entities, eq(entities.id, events.id))
          .where(
            and(
              eq(entities.createdBy, userId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .orderBy(asc(entities.createdAt))
          .pipe(Effect.orDie),
      listExportDocs: (viewer, userId) =>
        db
          .select({
            id: docs.id,
            title: entities.title,
            contentText: docs.contentText,
            createdAt: entities.createdAt,
          })
          .from(docs)
          .innerJoin(entities, eq(entities.id, docs.id))
          .where(
            and(
              eq(entities.createdBy, userId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .orderBy(asc(entities.createdAt))
          .pipe(Effect.orDie),
      listExportFiles: (viewer, userId) =>
        db
          .select({
            id: files.id,
            name: files.name,
            mime: files.mime,
            size: files.size,
            createdAt: entities.createdAt,
          })
          .from(files)
          .innerJoin(entities, eq(entities.id, files.id))
          .where(
            and(
              eq(files.uploadedBy, userId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .orderBy(asc(entities.createdAt))
          .pipe(Effect.orDie),
      listExportAiConversations: (userId) =>
        Effect.gen(function* () {
          const conversations = yield* db
            .select({
              id: aiConversations.id,
              title: aiConversations.title,
              createdAt: aiConversations.createdAt,
              updatedAt: aiConversations.updatedAt,
            })
            .from(aiConversations)
            .where(eq(aiConversations.userId, userId))
            .orderBy(asc(aiConversations.createdAt))
          const rows = yield* db
            .select({
              conversationId: aiMessages.conversationId,
              id: aiMessages.id,
              role: aiMessages.role,
              parts: aiMessages.parts,
              createdAt: aiMessages.createdAt,
            })
            .from(aiMessages)
            .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
            .where(eq(aiConversations.userId, userId))
            .orderBy(asc(aiMessages.createdAt))
          const byConversation = Map.groupBy(rows, (row) => row.conversationId)
          return conversations.map((conversation) => ({
            ...conversation,
            messages: (byConversation.get(conversation.id) ?? []).map((row) => ({
              id: row.id,
              role: row.role,
              parts: row.parts,
              createdAt: row.createdAt,
            })),
          }))
        }).pipe(Effect.orDie),
      listUserTrail: (userId) =>
        db
          .select({
            at: trailEvents.at,
            action: trailEvents.action,
            entityType: trailEvents.entityType,
            entityId: trailEvents.entityId,
          })
          .from(trailEvents)
          .where(and(eq(trailEvents.actorType, "user"), eq(trailEvents.actorId, userId)))
          .orderBy(asc(trailEvents.seq))
          .pipe(Effect.orDie),
    })
  }),
)
