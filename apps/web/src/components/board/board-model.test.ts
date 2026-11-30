import "../../../test/dom.ts"
import { describe, expect, test } from "bun:test"
import type { BoardId, ColumnId, EntityId, ProjectId, TaskId } from "@audit/domain/ids"
import type { BoardView, TaskCard } from "@audit/domain/tasks/schema"
import { appendColumnPage } from "../../lib/board-view.ts"
import { optimisticMove, placeCard } from "./board-model.ts"
// Loaded after dom.ts: the realtime module reads `window` when it is evaluated.
const { patchBoardView } = await import("../../lib/realtime.ts")

const todo = "col-todo" as ColumnId
const doing = "col-doing" as ColumnId

const card = (id: string, columnId: ColumnId, position: string): TaskCard => ({
  id: id as TaskId,
  key: `OPS-${id}`,
  projectId: "project-1" as ProjectId,
  projectKey: "OPS",
  boardId: "board-1" as BoardId,
  columnId,
  columnCategory: columnId === todo ? "todo" : "in_progress",
  title: `Task ${id}`,
  priority: "none",
  position,
  assignees: [],
  labels: [],
  tags: [],
  parentId: null,
  startAt: null,
  dueAt: null,
  estimate: null,
  completedAt: null,
  subtaskCount: 0,
  subtasksDone: 0,
  commentCount: 0,
  version: 1,
  updatedAt: new Date(0),
})

/** "To do" shows a and b of its four cards; "Doing" shows c, its only card. */
const view = (): BoardView => ({
  boardId: "board-1" as BoardId,
  columns: [
    {
      id: todo,
      name: "To do",
      category: "todo",
      position: "a",
      wipLimit: 3,
      overWipLimit: true,
      taskCount: 4,
      tasks: [card("a", todo, "a"), card("b", todo, "b")],
      nextCursor: "cursor-1",
    },
    {
      id: doing,
      name: "Doing",
      category: "in_progress",
      position: "b",
      wipLimit: null,
      overWipLimit: false,
      taskCount: 1,
      tasks: [card("c", doing, "c")],
      nextCursor: null,
    },
  ],
})

/** Every shown card id, and each column's count. */
const shape = (board: BoardView) => ({
  ids: board.columns.flatMap((column) => column.tasks.map((task): string => task.id)),
  counts: board.columns.map((column) => column.taskCount),
})

describe("board view cache", () => {
  test("a quick edit replaces the card without counting it again", () => {
    const edited = placeCard(view(), { ...card("a", todo, "a"), title: "Renamed" })
    expect(shape(edited)).toEqual({ ids: ["a", "b", "c"], counts: [4, 1] })
    expect(edited.columns[0]!.tasks[0]!.title).toBe("Renamed")
  })

  test("a move counts the card once, through the optimistic step and the server reply", () => {
    const request = {
      taskId: "a" as TaskId,
      columnId: doing,
      afterTaskId: "c" as TaskId,
      position: "d",
      version: 1,
      columnCategory: "in_progress" as const,
    }
    const optimistic = optimisticMove(view(), request)
    const confirmed = placeCard(optimistic, { ...card("a", doing, "d"), version: 2 })
    expect(shape(confirmed)).toEqual({ ids: ["b", "c", "a"], counts: [3, 2] })
    expect(confirmed.columns[0]!.overWipLimit).toBe(false)
  })

  test("the realtime echo of a move the client already applied changes no count", () => {
    const moved = placeCard(view(), card("a", doing, "d"))
    const echoed = patchBoardView(moved, {
      _tag: "TaskChanged",
      kind: "moved",
      entityId: "a" as EntityId,
      projectId: "project-1" as ProjectId,
      actorId: null,
      version: 2,
      boardId: "board-1" as BoardId,
      columnId: doing,
      columnCategory: "in_progress",
      position: "d",
      key: "OPS-a",
    })
    expect(echoed === undefined ? undefined : shape(echoed)).toEqual({
      ids: ["b", "c", "a"],
      counts: [3, 2],
    })
  })
  test("a card the view does not show is left to its page instead of being added", () => {
    const unloaded = placeCard(view(), card("z", todo, "z"))
    expect(shape(unloaded)).toEqual(shape(view()))
  })

  test("loading more never repeats a card already shown, in this column or another", () => {
    // "a" moved to Doing after the first page loaded; "b" was already shown in To do.
    const moved = placeCard(view(), card("a", doing, "d"))
    const page = {
      tasks: [card("a", todo, "a"), card("b", todo, "b"), card("x", todo, "x")],
      nextCursor: null,
    }
    const loaded = appendColumnPage(moved, todo, page)
    expect(shape(loaded)).toEqual({ ids: ["b", "x", "c", "a"], counts: [3, 2] })
    expect(loaded.columns[0]!.nextCursor).toBeNull()
  })
})
