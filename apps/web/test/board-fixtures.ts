import type { BoardId, ColumnId, ProjectId, TaskId } from "@audit/domain/ids"
import type { BoardView, TaskCard } from "@audit/domain/tasks/schema"

export const boardId = "00000000-0000-4000-8000-0000000000b1" as BoardId
export const otherBoardId = "00000000-0000-4000-8000-0000000000b2" as BoardId
export const projectId = "00000000-0000-4000-8000-0000000000a1" as ProjectId
export const todo = "00000000-0000-4000-8000-0000000000c1" as ColumnId
export const doing = "00000000-0000-4000-8000-0000000000c2" as ColumnId
export const done = "00000000-0000-4000-8000-0000000000c3" as ColumnId

/** A stable, distinct task id per short name: the name's character codes in hex. */
export const taskId = (name: string) =>
  `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").padStart(12, "0")}` as TaskId

export const card = (
  name: string,
  columnId: ColumnId,
  position: string,
  extra: Partial<TaskCard> = {},
): TaskCard => ({
  id: taskId(name),
  key: `OPS-${name}`,
  projectId,
  projectKey: "OPS",
  boardId,
  columnId,
  columnCategory: columnId === todo ? "todo" : columnId === doing ? "in_progress" : "done",
  title: `Task ${name}`,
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
  ...extra,
})

/**
 * "To do" (WIP limit 3) shows a and b of its four cards and has a next page; "Doing" shows c, its
 * only card; "Done" is empty.
 */
export const boardView = (): BoardView => ({
  boardId,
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
      nextCursor: "todo-page-2",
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
    {
      id: done,
      name: "Done",
      category: "done",
      position: "c",
      wipLimit: null,
      overWipLimit: false,
      taskCount: 0,
      tasks: [],
      nextCursor: null,
    },
  ],
})

/** Each column's shown card ids and count, in board order. */
export const columnsOf = (view: BoardView | undefined) =>
  view?.columns.map((column) => ({
    ids: column.tasks.map((task): string => task.id),
    count: column.taskCount,
    over: column.overWipLimit,
  }))
