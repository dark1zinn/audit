import type { BoardId, ProjectId, TaskId } from "@audit/domain/ids"
import type {
  CalendarQuery,
  Priority,
  SavedFilter,
  TaskCard,
  TaskDetail,
  TaskFilter,
} from "@audit/domain/tasks/schema"
import { ListTasksQuery } from "@audit/domain/tasks/schema"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import { currentUser } from "../current-user.ts"
import { NotFound } from "@audit/domain/errors"
import { filterConditions, taskRows, toCards } from "./cards.ts"
import { TaskReads } from "./ports.ts"

const PRIORITY_RANK: Record<Priority, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 }

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const compareDates = (a: Date | null, b: Date | null) => {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1
  return a.getTime() - b.getTime()
}

const numberOf = (card: TaskCard) => Number(card.key.slice(card.key.lastIndexOf("-") + 1))

const sortCards = (cards: ReadonlyArray<TaskCard>, sort: string, dir: "asc" | "desc") => {
  const compare = (a: TaskCard, b: TaskCard): number => {
    switch (sort) {
      case "priority":
        return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
      case "dueAt":
        return compareDates(a.dueAt, b.dueAt)
      case "updatedAt":
        return a.updatedAt.getTime() - b.updatedAt.getTime()
      case "number":
        return numberOf(a) - numberOf(b)
      default:
        return compareText(a.position, b.position)
    }
  }
  const sign = dir === "desc" ? -1 : 1
  return [...cards].sort((a, b) => sign * compare(a, b) || compareText(a.position, b.position))
}

interface Group {
  readonly key: string
  readonly label: string
  readonly tasks: TaskCard[]
}

/** Tasks belong to every group they match; unassigned and unlabelled tasks get their own group. */
const groupCards = (cards: ReadonlyArray<TaskCard>, groupBy: string) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    if (groupBy === "none") return [{ key: "all", label: "All tasks", tasks: [...cards] }]
    const groups = new Map<string, Group>()
    const add = (key: string, label: string, card: TaskCard) => {
      const group = groups.get(key) ?? { key, label, tasks: [] }
      group.tasks.push(card)
      groups.set(key, group)
    }
    if (groupBy === "column") {
      const ids = [...new Set(cards.map((card) => card.columnId))]
      const names = ids.length ? yield* reads.listColumnNames(ids) : []
      const nameOf = new Map<string, string>(names.map((row) => [row.id, row.name]))
      for (const card of cards) add(card.columnId, nameOf.get(card.columnId) ?? "", card)
    } else if (groupBy === "priority") {
      for (const card of cards) add(card.priority, card.priority, card)
    } else if (groupBy === "assignee") {
      const ids = [...new Set(cards.flatMap((card) => card.assignees))]
      const names = ids.length ? yield* reads.listDisplayNames(ids) : []
      const nameOf = new Map<string, string>(names.map((row) => [row.id, row.name]))
      for (const card of cards) {
        if (card.assignees.length === 0) add("none", "Unassigned", card)
        for (const userId of card.assignees) add(userId, nameOf.get(userId) ?? "", card)
      }
    } else {
      const ids = [...new Set(cards.flatMap((card) => card.labels))]
      const names = ids.length ? yield* reads.listLabelNames(ids) : []
      const nameOf = new Map<string, string>(names.map((row) => [row.id, row.name]))
      for (const card of cards) {
        if (card.labels.length === 0) add("none", "No label", card)
        for (const labelId of card.labels) add(labelId, nameOf.get(labelId) ?? "", card)
      }
    }
    return [...groups.values()]
  })

/** Board columns with their visible, filtered cards. WIP limits are warnings only. */
export const boardView = (boardId: BoardId, filter: TaskFilter) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const authz = yield* Authz
    yield* authz.requireOn("board.read", boardId)
    const columns = yield* reads.listBoardColumns(boardId)
    const conditions = yield* filterConditions(filter)
    const cards = yield* toCards(yield* taskRows({ ...conditions, boardId }))
    const ordered = [...cards].sort((a, b) => compareText(a.position, b.position))
    return {
      boardId,
      columns: columns.map((column) => {
        const inColumn = ordered.filter((card) => card.columnId === column.id)
        return {
          id: column.id,
          name: column.name,
          category: column.category,
          position: column.position,
          wipLimit: column.wipLimit,
          overWipLimit: column.wipLimit !== null && inColumn.length > column.wipLimit,
          tasks: inColumn,
        }
      }),
    }
  })

export const listTasks = (projectId: ProjectId, query: ListTasksQuery) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("project.read", projectId)
    const conditions = yield* filterConditions(query)
    const cards = yield* toCards(yield* taskRows({ ...conditions, projectId }))
    const sorted = sortCards(cards, query.sort ?? "position", query.sortDir ?? "asc")
    return { groups: yield* groupCards(sorted, query.groupBy ?? "none") }
  })

/** Open tasks assigned to the caller across every project they can see. */
export const myTasks = () =>
  Effect.gen(function* () {
    const userId = yield* currentUser("task.read")
    const cards = yield* toCards(yield* taskRows({ assigneeId: userId, open: true }))
    return [...cards].sort(
      (a, b) => compareDates(a.dueAt, b.dueAt) || b.updatedAt.getTime() - a.updatedAt.getTime(),
    )
  })

export const calendarItems = (projectId: ProjectId, query: CalendarQuery) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("project.read", projectId)
    const conditions = yield* filterConditions(query)
    const cards = yield* toCards(
      yield* taskRows({
        ...conditions,
        projectId,
        dueFrom: new Date(query.from),
        dueTo: new Date(query.to),
      }),
    )
    return cards.flatMap((card) =>
      card.dueAt === null
        ? []
        : [
            {
              id: card.id,
              key: card.key,
              title: card.title,
              dueAt: card.dueAt,
              startAt: card.startAt,
              columnCategory: card.columnCategory,
              assignees: card.assignees,
            },
          ],
    )
  })

/**
 * Full task view for the detail panel. Relations to tasks the caller cannot see keep their kind and
 * direction but carry no key or title.
 */
export const taskDetail = (taskId: TaskId) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const authz = yield* Authz
    yield* authz.requireOn("task.read", taskId)
    const me = yield* currentUser("task.read")
    const [row] = yield* taskRows({ id: taskId })
    if (!row) return yield* new NotFound({ entity: "task", id: taskId })
    const [card] = yield* toCards([row])
    if (!card) return yield* new NotFound({ entity: "task", id: taskId })

    const watcherIds = yield* reads.listWatchers(taskId)

    const relations = yield* Effect.forEach(yield* reads.listRelations(taskId), (target) =>
      Effect.gen(function* () {
        const [other] = yield* taskRows({ id: target.targetId as TaskId })
        return {
          kind: target.kind,
          direction: target.direction,
          targetId: target.targetId,
          key: other ? `${other.projectKey}-${other.number}` : null,
          title: other ? other.title : null,
          restricted: other === undefined,
        }
      }),
    )

    const comments = yield* reads.listComments(taskId)
    const activity = yield* reads.listActivity(taskId, 50)

    const myRole = (yield* authz.roleOn(me, taskId)) ?? "viewer"

    const detail: TaskDetail = {
      ...card,
      description: row.description,
      creatorId: row.creatorId,
      watching: watcherIds.includes(me),
      watchers: [...watcherIds],
      relations,
      comments: [...comments],
      activity: [...activity],
      myRole,
    }
    return detail
  })

export const taskByNumber = (projectId: ProjectId, number: number) =>
  Effect.gen(function* () {
    const [row] = yield* taskRows({ projectId, number })
    if (!row) return yield* new NotFound({ entity: "task", id: `${number}` })
    return yield* taskDetail(row.id)
  })

export const subtasksOf = (taskId: TaskId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("task.read", taskId)
    return yield* toCards(yield* taskRows({ parentId: taskId }))
  })

export const savedFiltersOf = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const userId = yield* currentUser("saved_filter.read")
    const rows = yield* reads.listSavedFilters(userId, projectId)
    return yield* Effect.forEach(rows, (row) =>
      Schema.decodeUnknownEffect(ListTasksQuery)(row.filter).pipe(
        Effect.map((filter): SavedFilter => ({
          id: row.id,
          projectId: row.projectId,
          name: row.name,
          filter,
        })),
        Effect.orDie,
      ),
    )
  })
