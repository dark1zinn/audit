import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  archiveProject,
  createProject,
  deleteColumn,
  unarchiveProject,
  updateColumn,
  updateProject,
} from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { loadBoard } from "@audit/application/projects/board-read"
import { createTask, moveTask, updateTask } from "@audit/application/tasks/commands"
import { taskDetail } from "@audit/application/tasks/queries"
import { backlinks } from "@audit/application/references"
import type { ColumnId, EntityId, ProjectId, TaskId, UserId } from "@audit/domain/ids"
import { keysBetween } from "@audit/domain/ordering"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type Person, exitAs, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { EventBus } from "@audit/application/shared/event-bus"
import { CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import { Cause, Effect, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person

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

/** Creates a project as the owner and returns its id and default board id. */
const newProject = async (key: string) => {
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key, name: `Project ${key}` }))
  const boardId = await runAs(database, owner.actor)(defaultBoardId(project.id as ProjectId))
  if (boardId === null) throw new Error("project has no default board")
  return { projectId: project.id as ProjectId, boardId }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
})

afterAll(() => database.drop())

describe("project creation", () => {
  test("creates a default board with backlog, todo, in progress and done columns", async () => {
    const { boardId } = await newProject("BOARD")
    const board = await runAs(database, owner.actor)(loadBoard(boardId))
    expect(board.columns.map((column) => column.category)).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "done",
    ])
  })
})

describe("task keys", () => {
  test("50 concurrent creates produce 50 distinct keys", async () => {
    const { boardId } = await newProject("CONC")
    const cards = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        runAs(database, owner.actor)(createTask.execute({ boardId, title: `Task ${index}` })),
      ),
    )
    expect(new Set(cards.map((card) => card.key)).size).toBe(50)
  })
})

describe("archived projects are read-only", () => {
  test("task creation fails with Forbidden until the project is unarchived", async () => {
    const { projectId, boardId } = await newProject("ARCH")
    await runAs(database, owner.actor)(archiveProject.execute({ projectId }))

    const blocked = await exitAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Blocked" }))
    expect(failureTag(blocked)).toBe("Forbidden")

    await runAs(database, owner.actor)(unarchiveProject.execute({ projectId }))
    const allowed = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Allowed" }))
    expect(allowed.title).toBe("Allowed")
  })
})

describe("done column completion", () => {
  test("moving into done sets completedAt and moving out clears it", async () => {
    const { boardId } = await newProject("DONE")
    const board = await runAs(database, owner.actor)(loadBoard(boardId))
    const todo = board.columns.find((column) => column.category === "todo")
    const done = board.columns.find((column) => column.category === "done")
    if (!todo || !done) throw new Error("default columns missing")

    const card = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Finish me", columnId: todo.id }))
    const finished = await runAs(
      database,
      owner.actor,
    )(moveTask.execute({ taskId: card.id, columnId: done.id, afterTaskId: null }))
    expect(finished.completedAt).not.toBeNull()

    const reopened = await runAs(
      database,
      owner.actor,
    )(moveTask.execute({ taskId: card.id, columnId: todo.id, afterTaskId: null }))
    expect(reopened.completedAt).toBeNull()
  })
})

describe("optimistic versions", () => {
  test("an update with a stale version is a Conflict", async () => {
    const { boardId } = await newProject("VERS")
    const card = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Versioned" }))
    const stale = await exitAs(
      database,
      owner.actor,
    )(updateTask.execute({ taskId: card.id, title: "Edited", version: card.version + 5 }))
    expect(failureTag(stale)).toBe("Conflict")
  })
})

describe("task description mentions", () => {
  test("become backlinks of the mentioned entity and follow description edits", async () => {
    const { boardId } = await newProject("MENT")
    const target = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Target" }))
    const mentionOf = (id: string) => ({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Depends on " },
            { type: "mention", attrs: { id, type: "task", label: "Target" } },
          ],
        },
      ],
    })
    const source = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Source", description: mentionOf(target.id) }))
    const linked = await runAs(database, owner.actor)(backlinks(target.id as EntityId))
    expect(
      linked.flatMap((group) => group.items.map((item) => [item.sourceId, item.snippet])),
    ).toEqual([[source.id, "Depends on @Target"]])

    await runAs(
      database,
      owner.actor,
    )(
      updateTask.execute({
        taskId: source.id as TaskId,
        description: { type: "doc", content: [] },
      }),
    )
    expect(await runAs(database, owner.actor)(backlinks(target.id as EntityId))).toEqual([])
  })
})

interface TaskPosition {
  readonly id: string
  readonly position: string
}

/** Positions of the column's tasks in byte order, as the board shows them. */
const columnPositions = async (columnId: string): Promise<ReadonlyArray<TaskPosition>> => {
  const rows = await database.superuser`
    select id, position from tasks where column_id = ${columnId} order by position collate "C"`
  return rows.map((row: TaskPosition) => ({ id: row.id, position: row.position }))
}

describe("task positions", () => {
  test("deleting a column appends its tasks after the target's last task in byte order", async () => {
    const { boardId } = await newProject("LPOS")
    const board = await runAs(database, owner.actor)(loadBoard(boardId))
    const [source, target] = board.columns
    const create = (title: string, columnId: string) =>
      runAs(
        database,
        owner.actor,
      )(createTask.execute({ boardId, title, columnId: columnId as ColumnId }))
    const upper = await create("Upper", target!.id)
    const lower = await create("Lower", target!.id)
    const moving = await create("Moving", source!.id)
    // 'V' < 'l' in byte order, but a linguistic collation sorts 'l' first.
    const after = keysBetween("V", null, 1)[0]!
    await database.superuser`update tasks set position = 'V' where id = ${upper.id}`
    await database.superuser`update tasks set position = ${after} where id = ${lower.id}`

    await runAs(
      database,
      owner.actor,
    )(
      deleteColumn.execute({
        columnId: source!.id as ColumnId,
        moveTasksTo: target!.id as ColumnId,
      }),
    )

    const positions = await columnPositions(target!.id)
    expect(positions.map((row) => row.id)).toEqual([upper.id, lower.id, moving.id])
    expect(new Set(positions.map((row) => row.position)).size).toBe(3)
  })

  test("placing after a task that shares its key with a neighbour", async () => {
    const { boardId } = await newProject("SPOS")
    const create = (title: string) =>
      runAs(database, owner.actor)(createTask.execute({ boardId, title }))
    const first = await create("First")
    const twin = await create("Twin")
    const last = await create("Last")
    const moving = await create("Moving")
    await database.superuser`update tasks set position = (select position from tasks where id = ${first.id})
      where id = ${twin.id}`

    const moved = await exitAs(
      database,
      owner.actor,
    )(
      moveTask.execute({
        taskId: moving.id as TaskId,
        columnId: first.columnId as ColumnId,
        afterTaskId: first.id as TaskId,
      }),
    )
    expect(failureTag(moved)).toBe("success")
    const ids = (await columnPositions(first.columnId)).map((row) => row.id)
    expect(ids.indexOf(moving.id)).toBe(2)
    expect(ids.at(-1)).toBe(last.id)
  })
})

describe("task changes in the trail", () => {
  test("a task update records every changed field", async () => {
    const { boardId } = await newProject("DIFF")
    const parent = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "P" }))
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "T" }))
    const dueAt = new Date("2027-01-15T10:00:00.000Z")
    await runAs(
      database,
      owner.actor,
    )(
      updateTask.execute({
        taskId: task.id as TaskId,
        assignees: [owner.userId],
        dueAt,
        estimate: 3,
        parentId: parent.id as TaskId,
        description: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Spec" }] }],
        },
      }),
    )

    const [entry] = await database.superuser`
      select diff, meta from trail_events where action = 'task.updated' and entity_id = ${task.id}`
    expect(entry.diff).toEqual({
      assignees: [[], [owner.userId]],
      dueAt: [null, dueAt.toISOString()],
      estimate: [null, 3],
      parentId: [null, parent.id],
    })
    expect(entry.meta.details).toEqual({ descriptionChanged: true })
  })

  test("deleting a column moves its tasks like task.move: versioned, trailed and announced", async () => {
    const { boardId } = await newProject("COLDEL")
    const board = await runAs(database, owner.actor)(loadBoard(boardId))
    const [source, target] = board.columns
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Moved", columnId: source!.id as ColumnId }))

    const published: Array<DomainEvent> = []
    await database.runtime.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus
        const capturing = EventBus.of({
          ...bus,
          publish: (events) => Effect.sync(() => published.push(...events)),
        })
        yield* deleteColumn
          .execute({ columnId: source!.id as ColumnId, moveTasksTo: target!.id as ColumnId })
          .pipe(Effect.provideService(EventBus, capturing))
      }).pipe(Effect.provideService(CurrentActor, owner.actor)),
    )

    const stale = await exitAs(
      database,
      owner.actor,
    )(updateTask.execute({ taskId: task.id as TaskId, title: "Stale", version: task.version }))
    expect(failureTag(stale)).toBe("Conflict")
    const trail = await database.superuser`
      select meta from trail_events where action = 'task.moved' and entity_id = ${task.id}`
    expect(trail.map((row: { meta: { details: unknown } }) => row.meta.details)).toEqual([
      { from: source!.id, to: target!.id },
    ])
    const moved = published.filter(
      (event) => event._tag === "TaskChanged" && event.entityId === task.id,
    )
    expect(moved).toMatchObject([
      { kind: "moved", columnId: target!.id, title: "Moved", key: task.key },
    ])
  })
})

describe("changing a column's category", () => {
  test("updates its tasks' completion and reports the real task count", async () => {
    const { boardId } = await newProject("CATG")
    const column = (await runAs(database, owner.actor)(loadBoard(boardId))).columns[0]!
    const columnId = column.id as ColumnId
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Done by category", columnId }))
    expect(task.completedAt).toBeNull()

    const done = await runAs(
      database,
      owner.actor,
    )(updateColumn.execute({ columnId, category: "done" }))
    expect(done.taskCount).toBe(1)
    const completed = await runAs(database, owner.actor)(taskDetail(task.id as TaskId))
    expect(completed.completedAt).not.toBeNull()

    await runAs(database, owner.actor)(updateColumn.execute({ columnId, category: "todo" }))
    const reopened = await runAs(database, owner.actor)(taskDetail(task.id as TaskId))
    expect(reopened.completedAt).toBeNull()
  })
})

describe("project lead", () => {
  test("an unknown lead is refused as invalid input", async () => {
    const { projectId } = await newProject("LEADX")
    const exit = await exitAs(
      database,
      owner.actor,
    )(updateProject.execute({ projectId, leadUserId: crypto.randomUUID() as UserId }))
    expect(failureTag(exit)).toBe("ValidationError")
  })
})

describe("concurrent moves into one column", () => {
  test("get distinct positions", async () => {
    const { boardId } = await newProject("RACE")
    const [source, target] = (await runAs(database, owner.actor)(loadBoard(boardId))).columns
    const first = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "First mover", columnId: source!.id as ColumnId }))
    const second = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Second mover", columnId: source!.id as ColumnId }))

    // Holds both tasks so the two moves start together once released.
    const released = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const blocker = database.superuser.begin(async (tx) => {
      await tx`select 1 from entities where id in (${first.id}, ${second.id}) for update`
      held.resolve()
      await released.promise
    })
    await held.promise
    const move = (taskId: string) =>
      exitAs(
        database,
        owner.actor,
      )(
        moveTask.execute({
          taskId: taskId as TaskId,
          columnId: target!.id as ColumnId,
          afterTaskId: null,
        }),
      )
    const moves = [move(first.id), move(second.id)]
    for (let attempt = 0; attempt < 100; attempt++) {
      const [{ waiting }] = await database.superuser`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`
      if (waiting >= 2) break
      await Bun.sleep(30)
    }
    released.resolve()
    await blocker
    for (const exit of await Promise.all(moves)) expect(failureTag(exit)).toBe("success")

    const positions = await database.superuser<Array<{ position: string }>>`
      select position from tasks where id in (${first.id}, ${second.id})`
    expect(new Set(positions.map((row) => row.position)).size).toBe(2)
  })
})
