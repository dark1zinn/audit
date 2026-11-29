import { CurrentActor } from "@audit/domain/actor"
import type { BoardId, ColumnId, ProjectId, TaskId } from "@audit/domain/ids"
import {
  type BoardColumnQuery,
  type CalendarQuery,
  ListTasksQuery,
  type ListTasksPageQuery,
  type Relation,
  type SavedFilter,
  TASK_PAGE_DEFAULT,
  type TaskCard,
  type TaskDetail,
  type TaskFilter,
  TaskSortField,
} from "@audit/domain/tasks/schema"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import { currentUser } from "../current-user.ts"
import { NotFound, ValidationError } from "@audit/domain/errors"
import { filterConditions, taskRows, toCards } from "./cards.ts"
import { type TaskPageKey, TaskReads, type TaskSortField as SortField } from "./ports.ts"

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const compareDates = (a: Date | null, b: Date | null) => {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1
  return a.getTime() - b.getTime()
}

// --- Page cursors -------------------------------------------------------------

/** A cursor carries its sort, so a cursor from another sort is rejected instead of misread. */
const CursorTuple = Schema.Tuple([
  TaskSortField,
  Schema.Literals(["asc", "desc"]),
  Schema.NullOr(Schema.String),
  Schema.String,
  Schema.String,
])

const decodeTuple = Schema.decodeUnknownOption(Schema.fromJsonString(CursorTuple))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** `YYYY-MM-DDTHH:MM:SS.ffffffZ` naming a real instant, as the adapter writes timestamps. */
const isTimestampText = (text: string) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(text)) return false
  const millis = Date.parse(`${text.slice(0, 23)}Z`)
  return !Number.isNaN(millis) && new Date(millis).toISOString().slice(0, 23) === text.slice(0, 23)
}

/** Whether `value` is a sort value the adapter could have produced for `sort`. */
const validSortValue = (sort: SortField, value: string | null) => {
  switch (sort) {
    case "position":
      return value === null
    case "priority":
    case "number":
      return value !== null && /^\d{1,9}$/.test(value)
    case "updatedAt":
      return value !== null && isTimestampText(value)
    case "dueAt":
      return value === null || isTimestampText(value)
  }
}

const encodeCursor = (sort: SortField, dir: "asc" | "desc", key: TaskPageKey) =>
  Buffer.from(JSON.stringify([sort, dir, key.value, key.position, key.id])).toString("base64url")

const decodeCursor = (cursor: string, sort: SortField, dir: "asc" | "desc") =>
  Effect.gen(function* () {
    const decoded = decodeTuple(Buffer.from(cursor, "base64url").toString("utf8"))
    if (decoded._tag === "Some") {
      const [cursorSort, cursorDir, value, position, id] = decoded.value
      if (
        cursorSort === sort &&
        cursorDir === dir &&
        validSortValue(sort, value) &&
        UUID.test(id)
      ) {
        const key: TaskPageKey = { value, position, id: id as TaskId }
        return key
      }
    }
    return yield* new ValidationError({
      message: "cursor does not belong to this list; start again without it",
      field: "cursor",
    })
  })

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

/**
 * Board columns with the first page of their visible, filtered cards (`limit` per column) and the
 * count of every matching card. WIP limits are warnings only.
 */
export const boardView = (boardId: BoardId, filter: TaskFilter & { readonly limit?: number }) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const authz = yield* Authz
    yield* authz.requireOn("board.read", boardId)
    const columns = yield* reads.listBoardColumns(boardId)
    const conditions = yield* filterConditions(filter)
    const heads = yield* reads.listBoardHeads(
      yield* CurrentActor,
      { ...conditions, boardId },
      filter.limit ?? TASK_PAGE_DEFAULT,
    )
    const totals = new Map(heads.totals.map((row) => [row.columnId, row.total]))
    const cards = yield* toCards(heads.rows)
    const ordered = cards.toSorted(
      (a, b) => compareText(a.position, b.position) || compareText(a.id, b.id),
    )
    return {
      boardId,
      columns: columns.map((column) => {
        const inColumn = ordered.filter((card) => card.columnId === column.id)
        const total = totals.get(column.id) ?? 0
        const last = inColumn.at(-1)
        return {
          id: column.id,
          name: column.name,
          category: column.category,
          position: column.position,
          wipLimit: column.wipLimit,
          overWipLimit: column.wipLimit !== null && total > column.wipLimit,
          taskCount: total,
          tasks: inColumn,
          nextCursor:
            total > inColumn.length && last !== undefined
              ? encodeCursor("position", "asc", {
                  value: null,
                  position: last.position,
                  id: last.id,
                })
              : null,
        }
      }),
    }
  })

/** A further page of one board column, continuing from the column's `nextCursor`. */
export const boardColumnTasks = (boardId: BoardId, columnId: ColumnId, query: BoardColumnQuery) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const authz = yield* Authz
    yield* authz.requireOn("board.read", boardId)
    const columns = yield* reads.listBoardColumns(boardId)
    if (!columns.some((column) => column.id === columnId)) {
      return yield* new NotFound({ entity: "column", id: columnId })
    }
    const conditions = yield* filterConditions(query)
    const after =
      query.cursor === undefined ? undefined : yield* decodeCursor(query.cursor, "position", "asc")
    const page = yield* reads.listTaskPage(
      yield* CurrentActor,
      { ...conditions, boardId, columnId },
      { sort: "position", dir: "asc", after, limit: query.limit ?? TASK_PAGE_DEFAULT },
    )
    return {
      tasks: yield* toCards(page.rows),
      nextCursor: page.next === null ? null : encodeCursor("position", "asc", page.next),
    }
  })

/** One page of the project's visible tasks, sorted, then grouped within the page. */
export const listTasks = (projectId: ProjectId, query: ListTasksPageQuery) =>
  Effect.gen(function* () {
    const reads = yield* TaskReads
    const authz = yield* Authz
    yield* authz.requireOn("project.read", projectId)
    const conditions = yield* filterConditions(query)
    const sort = query.sort ?? "position"
    const dir = query.sortDir ?? "asc"
    const after =
      query.cursor === undefined ? undefined : yield* decodeCursor(query.cursor, sort, dir)
    const page = yield* reads.listTaskPage(
      yield* CurrentActor,
      { ...conditions, projectId },
      { sort, dir, after, limit: query.limit ?? TASK_PAGE_DEFAULT },
    )
    const cards = yield* toCards(page.rows)
    return {
      groups: yield* groupCards(cards, query.groupBy ?? "none"),
      nextCursor: page.next === null ? null : encodeCursor(sort, dir, page.next),
    }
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
 * Full task view for the detail panel. Relations to tasks the caller cannot see are left out, so
 * nothing about them (id, kind, direction) leaks.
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
    const description = yield* reads.findDescription(taskId)

    const targets = yield* reads.listRelations(taskId)
    const visibleTargets =
      targets.length === 0
        ? []
        : yield* taskRows({ ids: targets.map((target) => target.targetId as TaskId) })
    const byId = new Map(visibleTargets.map((other) => [other.id as string, other]))
    const relations: Array<Relation> = []
    for (const target of targets) {
      const other = byId.get(target.targetId)
      if (other === undefined) continue
      relations.push({
        kind: target.kind,
        direction: target.direction,
        targetId: target.targetId,
        key: `${other.projectKey}-${other.number}`,
        title: other.title,
      })
    }

    const comments = yield* reads.listComments(taskId)
    const activity = yield* reads.listActivity(taskId, 50)

    const myRole = (yield* authz.roleOn(me, taskId)) ?? "viewer"

    const detail: TaskDetail = {
      ...card,
      description,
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
