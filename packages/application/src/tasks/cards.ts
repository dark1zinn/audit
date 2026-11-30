/**
 * Shared task reads. Every list goes through `taskRows`, which applies the caller's visibility, so
 * no query can leak a restricted task by forgetting a check.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { ValidationError } from "@audit/domain/errors"
import { parseTagQuery } from "@audit/domain/tags/schema"
import type { TaskCard, TaskFilter } from "@audit/domain/tasks/schema"
import { Effect } from "effect"
import { type TaskRow, type TaskRowFilter, TaskReads } from "./ports.ts"
import { TagStore } from "../tags/ports.ts"

/** Visible, live tasks matching `filter`, in no particular order. */
export const taskRows = (filter: TaskRowFilter) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const actor = yield* CurrentActor
    return yield* reads.listTasks(actor, filter)
  })

/** Converts a `TaskFilter` to row conditions. `mentionsMe` needs the caller's id. */
export const filterConditions = (filter: TaskFilter) =>
  Effect.gen(function* () {
    const actor = yield* CurrentActor
    const me = actorUserId(actor)
    const { text, tags: named } = parseTagQuery(filter.text ?? "")
    const tags = [...new Set([...(filter.tag === undefined ? [] : [filter.tag]), ...named])]
    const conditions: TaskRowFilter = {
      ...(filter.assigneeId === undefined ? {} : { assigneeId: filter.assigneeId }),
      ...(filter.labelId === undefined ? {} : { labelId: filter.labelId }),
      ...(tags.length === 0 ? {} : { tags }),
      ...(filter.priority === undefined ? {} : { priority: filter.priority }),
      ...(filter.category === undefined ? {} : { category: filter.category }),
      ...(filter.dueAfter === undefined
        ? {}
        : { dueAfter: yield* parseDate("dueAfter", filter.dueAfter) }),
      ...(filter.dueBefore === undefined
        ? {}
        : { dueBefore: yield* parseDate("dueBefore", filter.dueBefore) }),
      ...(text === "" ? {} : { titleContains: text }),
      ...(filter.mentionsMe === true && me !== null ? { mentioning: me } : {}),
      ...(filter.completed === undefined ? {} : { completed: filter.completed }),
    }
    return conditions
  })

const parseDate = (field: string, value: string) =>
  Effect.gen(function* () {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) {
      return yield* new ValidationError({ message: `${field} must be a date`, field })
    }
    return date
  })

/** Builds cards for rows with batched lookups for assignees, labels, subtasks and comments. */
export const toCards = (rows: ReadonlyArray<TaskRow>) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const ids = rows.map((row) => row.id)
    if (ids.length === 0) return [] as TaskCard[]
    const assigneeRows = yield* reads.listAssigneesOf(ids)
    const labelRows = yield* reads.listLabelsOf(ids)
    const tagRows = yield* (yield* TagStore).listTagsOf(ids)
    const subtaskRows = yield* reads.countSubtasks(yield* CurrentActor, ids)
    const commentRows = yield* reads.countComments(ids)

    const assignees = groupBy(assigneeRows, (row) => row.taskId)
    const labelIds = groupBy(labelRows, (row) => row.taskId)
    const tagPaths = groupBy(tagRows, (row) => row.entityId)
    const subtasks = new Map(subtaskRows.map((row) => [row.parentId, row]))
    const commentCounts = new Map(commentRows.map((row) => [row.taskId, row.count]))

    return rows.map((row): TaskCard => ({
      id: row.id,
      key: `${row.projectKey}-${row.number}`,
      projectId: row.projectId,
      projectKey: row.projectKey,
      boardId: row.boardId,
      columnId: row.columnId,
      columnCategory: row.columnCategory,
      title: row.title,
      priority: row.priority,
      position: row.position,
      assignees: (assignees.get(row.id) ?? []).map((item) => item.userId),
      labels: (labelIds.get(row.id) ?? []).map((item) => item.labelId),
      tags: (tagPaths.get(row.id) ?? []).map((item) => item.path),
      parentId: row.parentId,
      startAt: row.startAt,
      dueAt: row.dueAt,
      estimate: row.estimate,
      completedAt: row.completedAt,
      subtaskCount: subtasks.get(row.id)?.total ?? 0,
      subtasksDone: subtasks.get(row.id)?.done ?? 0,
      commentCount: commentCounts.get(row.id) ?? 0,
      version: row.version,
      updatedAt: row.updatedAt,
    }))
  })

const groupBy = <T, K>(items: ReadonlyArray<T>, key: (item: T) => K) => {
  const map = new Map<K, T[]>()
  for (const item of items) {
    const bucket = map.get(key(item))
    if (bucket === undefined) map.set(key(item), [item])
    else bucket.push(item)
  }
  return map
}
