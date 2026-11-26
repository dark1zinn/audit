/**
 * The signed-in person's own data. Shared content (tasks, comments, messages, events, docs, files)
 * is filtered by what the current actor can see, so nothing the person can no longer see leaks
 * out. AI conversations are private to the person and exported whole.
 */
import { CurrentActor } from "@audit/domain/actor"
import { NotFound } from "@audit/domain/errors"
import type { UserId } from "@audit/domain/ids"
import type { PersonalExport } from "@audit/domain/people/schema"
import { Effect } from "effect"
import { PeopleReads } from "./ports.ts"

export const buildPersonalExport = (userId: UserId) =>
  Effect.gen(function* () {
    const reads = yield* PeopleReads
    const viewer = yield* CurrentActor

    const profile = yield* reads.findExportProfile(userId)
    if (profile === undefined) return yield* new NotFound({ entity: "member", id: userId })

    const prefs = yield* reads.listNotificationPrefs(userId)
    const taskRows = yield* reads.listExportTasks(viewer, userId)
    const commentRows = yield* reads.listExportComments(viewer, userId)
    const messageRows = yield* reads.listExportMessages(viewer, userId)
    const eventRows = yield* reads.listExportEvents(viewer, userId)
    const docRows = yield* reads.listExportDocs(viewer, userId)
    const fileRows = yield* reads.listExportFiles(viewer, userId)
    const conversations = yield* reads.listExportAiConversations(userId)
    const trailRows = yield* reads.listUserTrail(userId)

    const bundle: PersonalExport = {
      exportedAt: new Date(),
      profile: { userId, ...profile },
      notificationPrefs: prefs,
      tasks: taskRows.map((row) => ({
        id: row.id,
        key: row.key,
        title: row.title,
        createdByMe: row.createdBy === userId,
        assignedToMe: row.assignedToMe,
        createdAt: row.createdAt,
      })),
      comments: commentRows,
      messages: messageRows,
      events: eventRows,
      docs: docRows,
      files: fileRows,
      aiConversations: conversations,
      trail: trailRows,
    }
    return bundle
  })
