import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { loadBoard } from "@audit/application/projects/board-read"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask } from "@audit/application/tasks/commands"
import {
  boardColumnTasks,
  boardView,
  listTasks,
  taskDetail,
} from "@audit/application/tasks/queries"
import type { BoardId, ColumnId, ProjectId, TaskId } from "@audit/domain/ids"
import type { ListTasksPageQuery, Priority, TaskCard } from "@audit/domain/tasks/schema"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let member: Person
let projectId: ProjectId
let boardId: BoardId
let todoColumnId: ColumnId
let doneColumnId: ColumnId
let secretId: TaskId
let openIds: TaskId[] = []
let doneIds: TaskId[] = []

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) =>
          typeof error === "object" && error !== null && "_tag" in error
            ? String(error._tag)
            : "unknown",
        ),
        Option.getOrElse(() => "defect"),
      )
    : "success"

const day = (offset: number) => new Date(Date.UTC(2027, 0, 10 + offset, 9))

/** Open tasks with repeated priorities and due dates, some without one, to exercise ties. */
const openTasks: ReadonlyArray<{ title: string; priority: Priority; dueAt: Date | null }> = [
  { title: "Alpha", priority: "high", dueAt: day(3) },
  { title: "Bravo", priority: "none", dueAt: null },
  { title: "Charlie", priority: "urgent", dueAt: day(1) },
  { title: "Delta", priority: "high", dueAt: day(1) },
  { title: "Echo", priority: "low", dueAt: null },
  { title: "Foxtrot", priority: "medium", dueAt: day(2) },
  { title: "Golf", priority: "high", dueAt: null },
]

const ids = (cards: ReadonlyArray<TaskCard>) => cards.map((card) => card.id)

const flatten = (groups: ReadonlyArray<{ tasks: ReadonlyArray<TaskCard> }>) =>
  groups.flatMap((group) => group.tasks)

/** Every page of the list, following `nextCursor` until it runs out. */
const allPages = async (actor: Person, query: ListTasksPageQuery) => {
  const pages: TaskCard[][] = []
  let cursor: string | undefined
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await runAs(
      database,
      actor.actor,
    )(listTasks(projectId, { ...query, ...(cursor === undefined ? {} : { cursor }) }))
    pages.push(flatten(page.groups))
    if (page.nextCursor === null) return pages
    cursor = page.nextCursor
  }
  throw new Error("paging did not end")
}

const RANK: Record<Priority, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 }

/** The sort value the list orders by; `null` only for a missing due date. */
const sortValue = (card: TaskCard, sort: string): number | null => {
  switch (sort) {
    case "priority":
      return RANK[card.priority]
    case "dueAt":
      return card.dueAt?.getTime() ?? null
    case "updatedAt":
      return card.updatedAt.getTime()
    default:
      return Number(card.key.slice(card.key.lastIndexOf("-") + 1))
  }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "PAGE", name: "Paging", visibility: "workspace" }))
  projectId = project.id as ProjectId
  boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
  const board = await runAs(database, owner.actor)(loadBoard(boardId))
  todoColumnId = board.columns.find((column) => column.category === "todo")!.id as ColumnId
  doneColumnId = board.columns.find((column) => column.category === "done")!.id as ColumnId

  for (const task of openTasks) {
    const created = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, columnId: todoColumnId, ...task }))
    openIds.push(created.id as TaskId)
  }
  for (const title of ["Hotel", "India"]) {
    const created = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, columnId: doneColumnId, title }))
    doneIds.push(created.id as TaskId)
  }
  const secret = await runAs(
    database,
    owner.actor,
  )(
    createTask.execute({
      boardId,
      columnId: todoColumnId,
      title: "Secret",
      description: { type: "doc", content: [{ type: "paragraph" }] },
    }),
  )
  secretId = secret.id as TaskId
  await database.superuser`update entities set restricted = true where id = ${secretId}`
})

afterAll(() => database.drop())

describe("list paging", () => {
  const sorts = ["position", "priority", "dueAt", "updatedAt", "number"] as const

  for (const sort of sorts) {
    for (const sortDir of ["asc", "desc"] as const) {
      test(`pages sorted by ${sort} ${sortDir} cover every task once, in order`, async () => {
        const whole = await runAs(
          database,
          owner.actor,
        )(listTasks(projectId, { sort, sortDir, limit: 200 }))
        expect(whole.nextCursor).toBeNull()
        const expected = ids(flatten(whole.groups))
        expect(new Set(expected)).toEqual(new Set([...openIds, ...doneIds, secretId]))

        const pages = await allPages(owner, { sort, sortDir, limit: 2 })
        expect(pages.length).toBe(Math.ceil(expected.length / 2))
        expect(pages.every((page) => page.length <= 2)).toBe(true)
        expect(pages.flatMap(ids)).toEqual(expected)

        if (sort === "position") return
        const values = flatten(whole.groups).map((card) => sortValue(card, sort))
        const present = values.filter((value) => value !== null)
        const sorted = [...present].sort((a, b) => (sortDir === "asc" ? a - b : b - a))
        expect(present).toEqual(sorted)
        // A missing due date sorts last ascending and first descending.
        const nulls = values.flatMap((value, index) => (value === null ? [index] : []))
        const expectedNulls = values
          .map((_, index) => index)
          .filter((index) =>
            sortDir === "asc" ? index >= present.length : index < values.length - present.length,
          )
        expect(nulls).toEqual(expectedNulls)
      })
    }
  }

  test("a page keeps grouping, so pages merge by group key", async () => {
    const first = await runAs(
      database,
      owner.actor,
    )(listTasks(projectId, { groupBy: "priority", sort: "priority", sortDir: "desc", limit: 3 }))
    expect(first.groups.map((group) => group.key)).toEqual(["urgent", "high"])
    expect(first.groups.flatMap((group) => group.tasks).length).toBe(3)
    expect(first.nextCursor).not.toBeNull()
  })

  test("the completed filter keeps completed or open tasks", async () => {
    const done = await allPages(owner, { completed: true, limit: 1 })
    expect(new Set(done.flatMap(ids))).toEqual(new Set(doneIds))
    const open = await allPages(owner, { completed: false, limit: 3 })
    expect(new Set(open.flatMap(ids))).toEqual(new Set([...openIds, secretId]))
  })

  test("paging leaves out tasks the caller cannot see", async () => {
    const pages = await allPages(member, { limit: 2 })
    const seen = pages.flatMap(ids)
    expect(seen).not.toContain(secretId)
    expect(new Set(seen)).toEqual(new Set([...openIds, ...doneIds]))
  })

  test("a cursor from another sort, or a forged one, is a validation error", async () => {
    const first = await runAs(
      database,
      owner.actor,
    )(listTasks(projectId, { sort: "priority", limit: 2 }))
    const cursor = first.nextCursor!
    const otherSort = await exitAs(
      database,
      owner.actor,
    )(listTasks(projectId, { sort: "dueAt", cursor }))
    expect(failureTag(otherSort)).toBe("ValidationError")
    const forged = Buffer.from(
      JSON.stringify(["dueAt", "asc", "2027-02-31T00:00:00.000000Z", "a", secretId]),
    ).toString("base64url")
    const badDate = await exitAs(
      database,
      owner.actor,
    )(listTasks(projectId, { sort: "dueAt", cursor: forged }))
    expect(failureTag(badDate)).toBe("ValidationError")
    const garbage = await exitAs(
      database,
      owner.actor,
    )(listTasks(projectId, { cursor: "not a cursor" }))
    expect(failureTag(garbage)).toBe("ValidationError")
  })

  test("the task detail still carries its description", async () => {
    const detail = await runAs(database, owner.actor)(taskDetail(secretId))
    expect(detail.description).toEqual({ type: "doc", content: [{ type: "paragraph" }] })
  })
})

describe("board column paging", () => {
  test("columns hold their first page, the total, and a cursor for the rest", async () => {
    const view = await runAs(database, owner.actor)(boardView(boardId, { limit: 3 }))
    const todo = view.columns.find((column) => column.id === todoColumnId)!
    expect(todo.taskCount).toBe(openIds.length + 1)
    expect(todo.tasks.length).toBe(3)
    expect(todo.nextCursor).not.toBeNull()
    const done = view.columns.find((column) => column.id === doneColumnId)!
    expect(done.taskCount).toBe(2)
    expect(done.nextCursor).toBeNull()

    const loaded = [...todo.tasks]
    let cursor = todo.nextCursor
    while (cursor !== null) {
      const page = await runAs(
        database,
        owner.actor,
      )(boardColumnTasks(boardId, todoColumnId, { cursor, limit: 3 }))
      loaded.push(...page.tasks)
      cursor = page.nextCursor
    }
    expect(new Set(ids(loaded))).toEqual(new Set([...openIds, secretId]))
    expect(loaded.length).toBe(openIds.length + 1)
    const positions = loaded.map((card) => card.position)
    expect(positions).toEqual([...positions].sort())
  })

  test("totals and pages leave out tasks the caller cannot see", async () => {
    const view = await runAs(database, member.actor)(boardView(boardId, { limit: 50 }))
    const todo = view.columns.find((column) => column.id === todoColumnId)!
    expect(todo.taskCount).toBe(openIds.length)
    expect(ids(todo.tasks)).not.toContain(secretId)
    const rest = await runAs(
      database,
      member.actor,
    )(boardColumnTasks(boardId, todoColumnId, { limit: 50 }))
    expect(ids(rest.tasks)).not.toContain(secretId)
  })

  test("the completed filter applies to board columns", async () => {
    const view = await runAs(database, owner.actor)(boardView(boardId, { completed: true }))
    const counts = Object.fromEntries(view.columns.map((column) => [column.id, column.taskCount]))
    expect(counts[todoColumnId]).toBe(0)
    expect(counts[doneColumnId]).toBe(2)
  })

  test("a column of another board answers NotFound", async () => {
    const other = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "OTHR", name: "Other", visibility: "workspace" }))
    const otherBoard = (await runAs(database, owner.actor)(defaultBoardId(other.id as ProjectId)))!
    const exit = await exitAs(database, owner.actor)(boardColumnTasks(otherBoard, todoColumnId, {}))
    expect(failureTag(exit)).toBe("NotFound")
  })
})
