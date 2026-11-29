/**
 * Hourly reminders. Each task notifies its assignees once per due date: the `dueNotifiedAt` and
 * `overdueNotifiedAt` markers are cleared whenever the due date changes.
 */
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { notify } from "../notifications/notify.ts"
import { type ReminderKind, TaskStore } from "./ports.ts"

const remindKind = (kind: ReminderKind) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const now = new Date()
    const rows = yield* store.listDueTasks(kind, now)
    for (const row of rows) {
      const assignees = yield* store.listAssignees(row.id)
      for (const userId of assignees) {
        yield* notify({
          userId,
          kind: kind === "due_soon" ? "task_due_soon" : "task_overdue",
          entityId: row.id,
          projectId: row.projectId,
          actorId: null,
          payload: { taskKey: row.key, title: row.title, dueAt: row.dueAt.toISOString() },
          groupKey: `${kind}:${row.id}:${row.dueAt.getTime()}`,
        })
      }
      yield* store.markReminded(row.id, kind, now)
    }
  })

export const remindDueSoon = Command.make("tasks.remind_due_soon", {
  input: Schema.Struct({}),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: () => remindKind("due_soon"),
})

export const remindOverdue = Command.make("tasks.remind_overdue", {
  input: Schema.Struct({}),
  output: Schema.Void,
  authorize: () => Effect.void,
  run: () => remindKind("overdue"),
})

export const dueSoonJob = defineJob("tasks.due_soon", Schema.Struct({}))
export const overdueJob = defineJob("tasks.overdue", Schema.Struct({}))
