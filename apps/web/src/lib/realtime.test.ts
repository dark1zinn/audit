import "../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import { QueryClient, type QueryKey } from "@tanstack/react-query"
import type { DomainEvent } from "@audit/domain/events"
import type { DocId, EntityId, UserId } from "@audit/domain/ids"
import type { BoardView, ListTasksQuery } from "@audit/domain/tasks/schema"
import {
  boardId,
  boardView,
  card,
  columnsOf,
  doing,
  done,
  otherBoardId,
  projectId,
  taskId,
  todo,
} from "../../test/board-fixtures.ts"
import { docKeys } from "../components/docs/queries.ts"
import { keys } from "./queries.ts"
// Loaded after dom.ts: the realtime module reads `window` when it is evaluated.
const { applyMessage } = await import("./realtime.ts")

type TaskChanged = Extract<DomainEvent, { _tag: "TaskChanged" }>

const taskEvent = (name: string, fields: Partial<TaskChanged>): TaskChanged => ({
  _tag: "TaskChanged",
  kind: "moved",
  entityId: taskId(name),
  projectId,
  actorId: null,
  version: 2,
  boardId,
  key: `OPS-${name}`,
  ...fields,
})

const deliver = (queryClient: QueryClient, event: DomainEvent) =>
  applyMessage(queryClient, { _tag: "Event", seq: 1, event })

const allTasks: ListTasksQuery = {}
const urgent: ListTasksQuery = { priority: "urgent" }

/** A client holding the board view under two filters, plus whatever `seed` adds. */
const cacheWith = (seed: (queryClient: QueryClient) => void = () => {}) => {
  const queryClient = new QueryClient()
  queryClient.setQueryData(keys.boardView(boardId, allTasks), boardView())
  queryClient.setQueryData(keys.boardView(boardId, urgent), boardView())
  seed(queryClient)
  return queryClient
}

const viewOf = (queryClient: QueryClient, query: ListTasksQuery = allTasks) =>
  queryClient.getQueryData<BoardView>(keys.boardView(boardId, query))

const stale = (queryClient: QueryClient, key: QueryKey) =>
  queryClient.getQueryState(key)?.isInvalidated ?? false

describe("realtime task events on the board", () => {
  test("a move by someone else moves the card in every cached view of the board", () => {
    const queryClient = cacheWith()
    deliver(
      queryClient,
      taskEvent("a", { columnId: doing, columnCategory: "in_progress", position: "d" }),
    )
    for (const query of [allTasks, urgent]) {
      expect(columnsOf(viewOf(queryClient, query))).toEqual([
        { ids: [taskId("b")], count: 3, over: false },
        { ids: [taskId("c"), taskId("a")], count: 2, over: false },
        { ids: [], count: 0, over: false },
      ])
      expect(stale(queryClient, keys.boardView(boardId, query))).toBe(false)
    }
    const moved = viewOf(queryClient)?.columns[1]?.tasks[1]
    expect(moved).toMatchObject({ columnId: doing, columnCategory: "in_progress", version: 2 })
  })

  test("a move within a column reorders it and keeps every count", () => {
    const queryClient = cacheWith()
    deliver(queryClient, taskEvent("a", { columnId: todo, position: "c" }))
    expect(columnsOf(viewOf(queryClient))?.[0]).toEqual({
      ids: [taskId("b"), taskId("a")],
      count: 4,
      over: true,
    })
  })

  test("a deleted card leaves its column and the count drops", () => {
    const queryClient = cacheWith()
    deliver(queryClient, taskEvent("a", { kind: "deleted" }))
    expect(columnsOf(viewOf(queryClient))?.[0]).toEqual({
      ids: [taskId("b")],
      count: 3,
      over: false,
    })
  })

  test("a move of a card the view has not loaded refetches the view instead of guessing", () => {
    const queryClient = cacheWith()
    deliver(queryClient, taskEvent("z", { columnId: done, position: "z" }))
    expect(viewOf(queryClient)).toEqual(boardView())
    expect(stale(queryClient, keys.boardView(boardId, allTasks))).toBe(true)
  })

  test("an edit cannot be patched from the event, so the board views refetch", () => {
    const queryClient = cacheWith()
    deliver(queryClient, taskEvent("a", { kind: "updated", title: "Renamed" }))
    expect(viewOf(queryClient)).toEqual(boardView())
    expect(stale(queryClient, keys.boardView(boardId, allTasks))).toBe(true)
    expect(stale(queryClient, keys.boardView(boardId, urgent))).toBe(true)
  })

  test("events of another board leave this board's views alone", () => {
    const queryClient = cacheWith()
    deliver(queryClient, taskEvent("a", { boardId: otherBoardId, columnId: doing, position: "d" }))
    expect(viewOf(queryClient)).toEqual(boardView())
    expect(stale(queryClient, keys.boardView(boardId, allTasks))).toBe(false)
  })

  test("a task event refreshes the task, task lists and calendars but not unrelated caches", () => {
    const task = keys.task(taskId("a"))
    const otherTask = keys.task(taskId("b"))
    const list = keys.tasks(projectId, {})
    const queryClient = cacheWith((client) => {
      for (const key of [task, otherTask, list, keys.members]) client.setQueryData(key, {})
    })
    deliver(queryClient, taskEvent("a", { kind: "updated" }))
    expect(stale(queryClient, task)).toBe(true)
    expect(stale(queryClient, list)).toBe(true)
    expect(stale(queryClient, otherTask)).toBe(false)
    expect(stale(queryClient, keys.members)).toBe(false)
  })

  test("the echo of the client's own move, already applied, changes nothing", () => {
    const queryClient = cacheWith()
    deliver(
      queryClient,
      taskEvent("a", { columnId: doing, columnCategory: "in_progress", position: "d" }),
    )
    const once = viewOf(queryClient)
    deliver(
      queryClient,
      taskEvent("a", { columnId: doing, columnCategory: "in_progress", position: "d" }),
    )
    expect(columnsOf(viewOf(queryClient))).toEqual(columnsOf(once))
    expect(viewOf(queryClient)?.columns[1]?.tasks.map((task) => task.id)).toEqual([
      card("c", doing, "c").id,
      taskId("a"),
    ])
  })
})

const docA = "00000000-0000-4000-8000-0000000000d1" as EntityId
const docB = "00000000-0000-4000-8000-0000000000d2" as EntityId
/** The key the doc page reads. */
const docOf = (entityId: EntityId) => docKeys.doc(entityId as string as DocId)

const withBacklinks = () =>
  cacheWith((client) => {
    client.setQueryData(docKeys.backlinks(docA), [])
    client.setQueryData(docKeys.backlinks(docB), [])
    client.setQueryData(docOf(docA), {})
  })

const backlinksChanged = (entityId: EntityId | null): DomainEvent => ({
  _tag: "BacklinksChanged",
  entityId,
  projectId: null,
  actorId: null,
  version: null,
})

describe("realtime events for docs and backlinks", () => {
  test("BacklinksChanged refreshes the backlinks of that entity only", () => {
    const queryClient = withBacklinks()
    deliver(queryClient, backlinksChanged(docA))
    expect(stale(queryClient, docKeys.backlinks(docA))).toBe(true)
    expect(stale(queryClient, docKeys.backlinks(docB))).toBe(false)
    expect(stale(queryClient, docOf(docA))).toBe(false)
  })

  test("BacklinksChanged without an entity refreshes nothing", () => {
    const queryClient = withBacklinks()
    deliver(queryClient, backlinksChanged(null))
    expect(stale(queryClient, docKeys.backlinks(docA))).toBe(false)
    expect(stale(queryClient, docKeys.backlinks(docB))).toBe(false)
  })

  test("a doc change refreshes that doc and every backlink list, not the board", () => {
    const queryClient = withBacklinks()
    deliver(queryClient, {
      _tag: "DocChanged",
      kind: "edited",
      entityId: docA,
      docId: docOf(docA)[1],
      projectId: null,
      actorId: null,
      version: 3,
    })
    expect(stale(queryClient, docOf(docA))).toBe(true)
    expect(stale(queryClient, docKeys.backlinks(docA))).toBe(true)
    expect(stale(queryClient, docKeys.backlinks(docB))).toBe(true)
    expect(stale(queryClient, keys.boardView(boardId, allTasks))).toBe(false)
  })

  test("a resync refetches every cached query", () => {
    const queryClient = withBacklinks()
    applyMessage(queryClient, { _tag: "Resync", reason: "gap" })
    for (const query of queryClient.getQueryCache().getAll()) {
      expect(query.state.isInvalidated).toBe(true)
    }
  })
})

describe("realtime events for the person's own settings", () => {
  test("PreferencesChanged refetches Me in the person's other tabs, nothing else", () => {
    const queryClient = cacheWith((client) => {
      client.setQueryData(keys.session, {})
      client.setQueryData(keys.members, [])
    })
    deliver(queryClient, {
      _tag: "PreferencesChanged",
      userId: "00000000-0000-4000-8000-0000000000e1" as UserId,
      entityId: null,
      projectId: null,
      actorId: null,
      version: null,
    })
    expect(stale(queryClient, keys.session)).toBe(true)
    expect(stale(queryClient, keys.members)).toBe(false)
    expect(stale(queryClient, keys.boardView(boardId, allTasks))).toBe(false)
  })
})
