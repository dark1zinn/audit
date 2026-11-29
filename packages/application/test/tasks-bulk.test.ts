import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { loadBoard } from "@audit/application/projects/board-read"
import { createProject, grantProjectAccess } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import {
  bulkAssignTasks,
  bulkDeleteTasks,
  bulkMoveTasks,
  createTask,
  linkTask,
  unlinkTask,
} from "@audit/application/tasks/commands"
import { resolveEntities } from "@audit/application/references"
import { taskDetail } from "@audit/application/tasks/queries"
import type { BoardId, ColumnId, EntityId, ProjectId, TaskId, UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let editor: Person
let readable: { boardId: BoardId; projectId: ProjectId }
let hidden: { boardId: BoardId; projectId: ProjectId }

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

const newRestrictedProject = async (key: string) => {
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key, name: `Project ${key}`, visibility: "restricted" }))
  const projectId = project.id as ProjectId
  const boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
  return { projectId, boardId }
}

const boardColumns = async (boardId: BoardId) => {
  const board = await runAs(database, owner.actor)(loadBoard(boardId))
  return board.columns.map((column) => column.id as ColumnId)
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  editor = await addPerson(database, owner, "Eli", "member")
  readable = await newRestrictedProject("BULKOK")
  hidden = await newRestrictedProject("BULKNO")
  await runAs(
    database,
    owner.actor,
  )(
    grantProjectAccess.execute({
      projectId: readable.projectId,
      principalType: "user",
      principalId: editor.userId,
      role: "editor",
    }),
  )
})

afterAll(() => database.drop())

describe("bulk commands with a task the actor cannot edit", () => {
  test("bulk move fails and moves none of the tasks", async () => {
    const own = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Movable" }))
    const other = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hidden.boardId, title: "Unreachable" }))
    const columns = await boardColumns(readable.boardId)
    const target = columns[columns.length - 1]!

    const exit = await exitAs(
      database,
      editor.actor,
    )(
      bulkMoveTasks.execute({
        taskIds: [own.id as TaskId, other.id as TaskId],
        columnId: target,
      }),
    )
    expect(failureTag(exit)).toBe("NotFound")

    const after = await runAs(database, owner.actor)(taskDetail(own.id as TaskId))
    expect(after.columnId).toBe(columns[0]!)
  })

  test("bulk assign fails and assigns none of the tasks", async () => {
    const own = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Assignable" }))
    const other = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hidden.boardId, title: "Hidden assign" }))

    const exit = await exitAs(
      database,
      editor.actor,
    )(
      bulkAssignTasks.execute({
        taskIds: [own.id as TaskId, other.id as TaskId],
        add: [editor.userId as UserId],
        remove: [],
      }),
    )
    expect(failureTag(exit)).toBe("NotFound")

    const after = await runAs(database, owner.actor)(taskDetail(own.id as TaskId))
    expect(after.assignees).not.toContain(editor.userId)
  })

  test("bulk delete fails and deletes none of the tasks", async () => {
    const own = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Survivor" }))
    const other = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hidden.boardId, title: "Guarded" }))

    const exit = await exitAs(
      database,
      editor.actor,
    )(bulkDeleteTasks.execute({ taskIds: [own.id as TaskId, other.id as TaskId] }))
    expect(failureTag(exit)).toBe("Forbidden")

    const still = await runAs(database, owner.actor)(taskDetail(own.id as TaskId))
    expect(still.id).toBe(own.id)
  })
})

describe("bulk delete", () => {
  test("deletes a parent listed before its own subtask", async () => {
    const parent = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Bulk parent" }))
    const child = await runAs(
      database,
      owner.actor,
    )(
      createTask.execute({
        boardId: readable.boardId,
        title: "Bulk child",
        parentId: parent.id as TaskId,
      }),
    )

    await runAs(
      database,
      owner.actor,
    )(bulkDeleteTasks.execute({ taskIds: [parent.id as TaskId, child.id as TaskId] }))

    for (const id of [parent.id, child.id]) {
      const exit = await exitAs(database, owner.actor)(taskDetail(id as TaskId))
      expect(failureTag(exit)).toBe("NotFound")
    }
  })
})

describe("what a user without access learns about restricted tasks", () => {
  test("relations to tasks they cannot see are left out", async () => {
    const source = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Source" }))
    const secret = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hidden.boardId, title: "Top secret title" }))

    await runAs(
      database,
      owner.actor,
    )(
      linkTask.execute({
        taskId: source.id as TaskId,
        targetId: secret.id as TaskId,
        kind: "relates",
      }),
    )

    const seen = await runAs(database, editor.actor)(taskDetail(source.id as TaskId))
    expect(seen.relations).toEqual([])
    expect(JSON.stringify(seen)).not.toContain(secret.id)
    const seenByOwner = await runAs(database, owner.actor)(taskDetail(source.id as TaskId))
    expect(seenByOwner.relations.map((item) => item.targetId)).toEqual([secret.id])
  })

  test("subtask counts leave out subtasks they cannot see", async () => {
    const parent = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Counted parent" }))
    const parentId = parent.id as TaskId
    await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Open subtask", parentId }))
    const secret = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Secret subtask", parentId }))
    await database.superuser`update entities set restricted = true where id = ${secret.id}`

    const seen = await runAs(database, editor.actor)(taskDetail(parentId))
    expect(seen.subtaskCount).toBe(1)
    const seenByOwner = await runAs(database, owner.actor)(taskDetail(parentId))
    expect(seenByOwner.subtaskCount).toBe(2)
  })

  test("resolving an invisible id answers like resolving a missing one", async () => {
    const secret = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hidden.boardId, title: "Unresolvable" }))
    const secretId = secret.id as EntityId
    const missingId = crypto.randomUUID() as EntityId

    const refs = await runAs(database, editor.actor)(resolveEntities([secretId, missingId]))
    expect(refs[secretId]).toEqual({ id: secretId, restricted: true, deleted: false })
    expect(refs[missingId]).toEqual({ id: missingId, restricted: true, deleted: false })
  })
})

describe("create response", () => {
  test("returns the human key built from the project key and sequence", async () => {
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Keyed" }))
    expect(task.key).toMatch(/^BULKOK-\d+$/)
    expect(task.projectKey).toBe("BULKOK")
  })
})

describe("task input validation", () => {
  test("bulk unassign tells only the people who were assigned", async () => {
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Never assigned" }))

    await runAs(
      database,
      owner.actor,
    )(
      bulkAssignTasks.execute({
        taskIds: [task.id as TaskId],
        add: [],
        remove: [editor.userId as UserId],
      }),
    )

    const rows = await database.superuser`
      select 1 from notifications where entity_id = ${task.id} and kind = 'task_unassigned'`
    expect(rows.length).toBe(0)
  })

  test("a task links only to another task", async () => {
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Linker" }))

    const exit = await exitAs(
      database,
      owner.actor,
    )(
      linkTask.execute({
        taskId: task.id as TaskId,
        targetId: readable.boardId as string as TaskId,
        kind: "relates",
      }),
    )
    expect(failureTag(exit)).toBe("ValidationError")
  })

  test("bulk actions take a bounded number of tasks", async () => {
    const taskIds = Array.from({ length: 501 }, () => crypto.randomUUID())
    const exit = await exitAs(database, owner.actor)(bulkDeleteTasks.executeUnknown({ taskIds }))
    expect(failureTag(exit)).toBe("ValidationError")
  })

  test("a top-level task has no parent", async () => {
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Top level" }))
    expect(task.parentId).toBeNull()
  })
})

describe("unlinking", () => {
  test("a relation to a task the caller cannot see cannot be removed", async () => {
    const source = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: readable.boardId, title: "Unlink source" }))
    const secret = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: hidden.boardId, title: "Unlink secret" }))
    const link = {
      taskId: source.id as TaskId,
      targetId: secret.id as TaskId,
      kind: "relates" as const,
    }
    await runAs(database, owner.actor)(linkTask.execute(link))

    const exit = await exitAs(database, editor.actor)(unlinkTask.execute(link))
    expect(failureTag(exit)).toBe("NotFound")
    const seenByOwner = await runAs(database, owner.actor)(taskDetail(source.id as TaskId))
    expect(seenByOwner.relations.map((item) => item.targetId)).toEqual([secret.id])
  })
})
