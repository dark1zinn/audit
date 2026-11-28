import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { loadBoard } from "@audit/application/projects/board-read"
import { createProject, grantProjectAccess } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import {
  bulkDeleteTasks,
  createComment,
  createTask,
  deleteTask,
  moveTask,
  updateTask,
} from "@audit/application/tasks/commands"
import { taskDetail } from "@audit/application/tasks/queries"
import type { BoardId, ColumnId, ProjectId, TaskId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let people: Record<Role, Person>
let boardId: BoardId
let doneColumnId: ColumnId

const roles = ["viewer", "commenter", "editor", "manager", "stranger"] as const
type Role = (typeof roles)[number]
type Outcome = Record<Role, string>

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

/** Runs `attempt` as each fixture person and records the tag of every outcome. */
const outcomes = async (
  attempt: (person: Person) => Promise<Exit.Exit<unknown, unknown>>,
): Promise<Outcome> => {
  const result = {} as Outcome
  for (const role of roles) result[role] = failureTag(await attempt(people[role]))
  return result
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "PERM", name: "Permissions", visibility: "restricted" }))
  const projectId = project.id as ProjectId
  boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
  const board = await runAs(database, owner.actor)(loadBoard(boardId))
  doneColumnId = board.columns[1]!.id as ColumnId

  const granted: Array<[Role, "viewer" | "commenter" | "editor" | "manager"]> = [
    ["viewer", "viewer"],
    ["commenter", "commenter"],
    ["editor", "editor"],
    ["manager", "manager"],
  ]
  const entries: Partial<Record<Role, Person>> = {}
  for (const [name, role] of granted) {
    const person = await addPerson(database, owner, name, "member")
    entries[name] = person
    await runAs(
      database,
      owner.actor,
    )(
      grantProjectAccess.execute({
        projectId,
        principalType: "user",
        principalId: person.userId,
        role,
      }),
    )
  }
  entries.stranger = await addPerson(database, owner, "stranger", "member")
  people = entries as Record<Role, Person>
})

afterAll(() => database.drop())

const create = (person: Person, title: string) =>
  runAs(database, person.actor)(createTask.execute({ boardId, title }))

describe("task commands by resource role", () => {
  test("task.create needs editor on the board", async () => {
    const result = await outcomes((person) =>
      exitAs(database, person.actor)(createTask.execute({ boardId, title: "Created" })),
    )
    expect(result).toEqual({
      viewer: "Forbidden",
      commenter: "Forbidden",
      editor: "success",
      manager: "success",
      stranger: "NotFound",
    })
  })

  test("task.update needs editor on the task", async () => {
    const task = await create(owner, "Update target")
    const result = await outcomes((person) =>
      exitAs(
        database,
        person.actor,
      )(updateTask.execute({ taskId: task.id as TaskId, title: "Renamed" })),
    )
    expect(result).toEqual({
      viewer: "Forbidden",
      commenter: "Forbidden",
      editor: "success",
      manager: "success",
      stranger: "NotFound",
    })
  })

  test("task.move needs editor on the task", async () => {
    const task = await create(owner, "Move target")
    const result = await outcomes((person) =>
      exitAs(
        database,
        person.actor,
      )(moveTask.execute({ taskId: task.id as TaskId, columnId: doneColumnId, afterTaskId: null })),
    )
    expect(result).toEqual({
      viewer: "Forbidden",
      commenter: "Forbidden",
      editor: "success",
      manager: "success",
      stranger: "NotFound",
    })
  })

  test("task.delete on own task needs only editor (delete_own)", async () => {
    const result = await outcomes(async (person) => {
      const task = await create(people.editor, "Editor's own")
      return exitAs(database, person.actor)(deleteTask.execute({ taskId: task.id as TaskId }))
    })
    expect(result).toEqual({
      viewer: "Forbidden",
      commenter: "Forbidden",
      editor: "success",
      manager: "success",
      stranger: "NotFound",
    })
  })

  test("task.delete on another's task needs manager", async () => {
    const result = await outcomes(async (person) => {
      const task = await create(owner, "Owner's task")
      return exitAs(database, person.actor)(deleteTask.execute({ taskId: task.id as TaskId }))
    })
    expect(result).toEqual({
      viewer: "Forbidden",
      commenter: "Forbidden",
      editor: "Forbidden",
      manager: "success",
      stranger: "NotFound",
    })
  })

  test("comment.create needs commenter", async () => {
    const task = await create(owner, "Comment target")
    const body = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
    }
    const result = await outcomes((person) =>
      exitAs(database, person.actor)(createComment.execute({ taskId: task.id as TaskId, body })),
    )
    expect(result).toEqual({
      viewer: "Forbidden",
      commenter: "success",
      editor: "success",
      manager: "success",
      stranger: "NotFound",
    })
  })

  test("comment.create refuses an anchor larger than a selection", async () => {
    const task = await create(owner, "Anchor target")
    const body = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
    }
    const refused = await exitAs(
      database,
      owner.actor,
    )(
      createComment.execute({
        taskId: task.id as TaskId,
        body,
        anchor: { quote: "q".repeat(5_000) },
      }),
    )
    expect(refused._tag).toBe("Failure")
  })
})

/** A task on the board, restricted so only owners, admins and `grants` can see it. */
const restrictedTask = async (
  title: string,
  grants: ReadonlyArray<[Person, "viewer" | "editor"]> = [],
) => {
  const task = await create(owner, title)
  await database.superuser`update entities set restricted = true where id = ${task.id}`
  for (const [person, role] of grants) {
    await database.superuser`insert into access_entries (resource_id, principal_type, principal_id, role)
      values (${task.id}, 'user', ${person.userId}, ${role})`
  }
  return task.id as TaskId
}

/** The failure without its `id`, to compare errors about different ids. */
const failureWithoutId = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) => {
          const { id: _id, ...rest } = error as { readonly id?: unknown }
          return JSON.stringify(rest)
        }),
        Option.getOrElse(() => "defect"),
      )
    : "success"

describe("setting a task's parent", () => {
  test("an invisible parent and a missing parent fail the same way", async () => {
    const secret = await restrictedTask("Hidden parent")
    const missing = crypto.randomUUID() as TaskId
    const own = await create(people.editor, "Editor's task")
    const reparent = (parentId: TaskId) =>
      exitAs(
        database,
        people.editor.actor,
      )(updateTask.execute({ taskId: own.id as TaskId, parentId }))
    const createUnder = (parentId: TaskId) =>
      exitAs(
        database,
        people.editor.actor,
      )(createTask.execute({ boardId, title: "Child", parentId }))

    for (const attempt of [reparent, createUnder]) {
      const hidden = await attempt(secret)
      const absent = await attempt(missing)
      expect(failureTag(hidden)).toBe("NotFound")
      expect(failureTag(absent)).toBe("NotFound")
      expect(failureWithoutId(hidden)).toBe(failureWithoutId(absent))
    }
    const parent = await runAs(database, owner.actor)(taskDetail(own.id as TaskId))
    expect(parent.parentId as string | null).toBe(boardId)
  })

  test("the destination parent needs editor", async () => {
    const viewOnly = await restrictedTask("View-only parent", [[people.editor, "viewer"]])
    const own = await create(people.editor, "Editor's movable task")
    const reparent = await exitAs(
      database,
      people.editor.actor,
    )(updateTask.execute({ taskId: own.id as TaskId, parentId: viewOnly }))
    expect(failureTag(reparent)).toBe("Forbidden")
    const createUnder = await exitAs(
      database,
      people.editor.actor,
    )(createTask.execute({ boardId, title: "Child", parentId: viewOnly }))
    expect(failureTag(createUnder)).toBe("Forbidden")

    const editable = await restrictedTask("Editable parent", [[people.editor, "editor"]])
    const moved = await runAs(
      database,
      people.editor.actor,
    )(updateTask.execute({ taskId: own.id as TaskId, parentId: editable }))
    expect(moved.parentId).toBe(editable)
  })

  test("moving out of a restricted parent needs editor on that parent", async () => {
    const parent = await restrictedTask("Restricted parent", [[people.editor, "viewer"]])
    const child = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Granted subtask", parentId: parent }))
    await database.superuser`insert into access_entries (resource_id, principal_type, principal_id, role)
      values (${child.id}, 'user', ${people.editor.userId}, 'editor')`

    const renamed = await runAs(
      database,
      people.editor.actor,
    )(updateTask.execute({ taskId: child.id as TaskId, title: "Renamed subtask" }))
    expect(renamed.parentId).toBe(parent)

    const out = await exitAs(
      database,
      people.editor.actor,
    )(updateTask.execute({ taskId: child.id as TaskId, parentId: null }))
    expect(failureTag(out)).toBe("Forbidden")
    const still = await runAs(database, owner.actor)(taskDetail(child.id as TaskId))
    expect(still.parentId).toBe(parent)

    await database.superuser`update access_entries set role = 'editor'
      where resource_id = ${parent} and principal_id = ${people.editor.userId}`
    const moved = await runAs(
      database,
      people.editor.actor,
    )(updateTask.execute({ taskId: child.id as TaskId, parentId: null }))
    expect(moved.parentId as string | null).toBe(boardId)
  })
})

describe("deleting a task with subtasks", () => {
  test("an editor cannot delete their own task when a subtask needs the manager role", async () => {
    const others = await create(owner, "Owner's task moved under the editor's")
    const own = await create(people.editor, "Editor's parent")
    await runAs(
      database,
      people.editor.actor,
    )(updateTask.execute({ taskId: others.id as TaskId, parentId: own.id as TaskId }))

    const single = await exitAs(
      database,
      people.editor.actor,
    )(deleteTask.execute({ taskId: own.id as TaskId }))
    expect(failureTag(single)).toBe("Forbidden")
    const bulk = await exitAs(
      database,
      people.editor.actor,
    )(bulkDeleteTasks.execute({ taskIds: [own.id as TaskId] }))
    expect(failureTag(bulk)).toBe("Forbidden")
    const still = await runAs(database, owner.actor)(taskDetail(others.id as TaskId))
    expect(still.parentId).toBe(own.id)

    await runAs(database, people.manager.actor)(deleteTask.execute({ taskId: own.id as TaskId }))
    const gone = await exitAs(database, owner.actor)(taskDetail(others.id as TaskId))
    expect(failureTag(gone)).toBe("NotFound")
  })

  /** A task the owner creates under `parentId` and restricts, so the editor cannot see it. */
  const hiddenUnder = async (parentId: TaskId, title: string) => {
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title, parentId }))
    await database.superuser`update entities set restricted = true where id = ${task.id}`
    const probe = await exitAs(database, people.editor.actor)(taskDetail(task.id as TaskId))
    expect(failureTag(probe)).toBe("NotFound")
    return task.id as TaskId
  }

  const parentOf = async (taskId: TaskId) =>
    (await runAs(database, owner.actor)(taskDetail(taskId))).parentId as string | null

  test("a hidden subtask is kept and moves to the nearest surviving ancestor", async () => {
    const outer = await create(people.editor, "Surviving ancestor")
    const doomed = await runAs(
      database,
      people.editor.actor,
    )(createTask.execute({ boardId, title: "Doomed parent", parentId: outer.id as TaskId }))
    const visibleChild = await runAs(
      database,
      people.editor.actor,
    )(createTask.execute({ boardId, title: "Doomed child", parentId: doomed.id as TaskId }))
    const hiddenDirect = await hiddenUnder(doomed.id as TaskId, "Hidden direct subtask")
    const hiddenDeep = await hiddenUnder(visibleChild.id as TaskId, "Hidden deep subtask")
    const grandchild = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Below the hidden one", parentId: hiddenDirect }))

    await runAs(database, people.editor.actor)(deleteTask.execute({ taskId: doomed.id as TaskId }))

    for (const gone of [doomed.id, visibleChild.id]) {
      const exit = await exitAs(database, owner.actor)(taskDetail(gone as TaskId))
      expect(failureTag(exit)).toBe("NotFound")
    }
    expect(await parentOf(hiddenDirect)).toBe(outer.id)
    expect(await parentOf(hiddenDeep)).toBe(outer.id)
    expect(await parentOf(grandchild.id as TaskId)).toBe(hiddenDirect)
    const stillHidden = await exitAs(database, people.editor.actor)(taskDetail(hiddenDirect))
    expect(failureTag(stillHidden)).toBe("NotFound")
    const [trail] = await database.superuser<
      Array<{ diff: Record<string, unknown> }>
    >`select diff from trail_events where entity_id = ${hiddenDirect} and action = 'task.updated'
      order by seq desc limit 1`
    expect(trail?.diff).toEqual({ parentId: [doomed.id, outer.id] })
  })

  test("bulk delete keeps hidden subtasks at the nearest surviving ancestor", async () => {
    const first = await create(people.editor, "Bulk first")
    const hiddenA = await hiddenUnder(first.id as TaskId, "Hidden under bulk first")
    const second = await create(people.editor, "Bulk second")
    const nested = await runAs(
      database,
      people.editor.actor,
    )(createTask.execute({ boardId, title: "Bulk nested", parentId: second.id as TaskId }))
    const hiddenB = await hiddenUnder(nested.id as TaskId, "Hidden under bulk nested")

    await runAs(
      database,
      people.editor.actor,
    )(
      bulkDeleteTasks.execute({
        taskIds: [nested.id as TaskId, second.id as TaskId, first.id as TaskId],
      }),
    )

    expect(await parentOf(hiddenA)).toBe(boardId)
    expect(await parentOf(hiddenB)).toBe(boardId)
  })

  test("an editor can delete their own task with their own subtasks", async () => {
    const own = await create(people.editor, "Editor's tree")
    const child = await runAs(
      database,
      people.editor.actor,
    )(createTask.execute({ boardId, title: "Editor's subtask", parentId: own.id as TaskId }))
    await runAs(database, people.editor.actor)(deleteTask.execute({ taskId: own.id as TaskId }))
    const gone = await exitAs(database, owner.actor)(taskDetail(child.id as TaskId))
    expect(failureTag(gone)).toBe("NotFound")
  })
})
