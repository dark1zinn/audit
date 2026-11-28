import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { updateRetention } from "@audit/application/admin/commands"
import { purgeSoftDeleted } from "@audit/application/admin/retention"
import { createDoc, deleteDoc } from "@audit/application/docs/commands"
import { createDocComment, listDocComments } from "@audit/application/docs/comments"
import { softDeleteEntity } from "@audit/application/entities"
import { cleanupOrphanedFiles } from "@audit/application/files/cleanup"
import { uploadFile } from "@audit/application/files/commands"
import { openFile } from "@audit/application/files/queries"
import {
  createBoard,
  createColumn,
  createProject,
  deleteBoard,
  deleteColumn,
  grantProjectAccess,
} from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { resolveEntities } from "@audit/application/references"
import { createComment, createTask, deleteTask } from "@audit/application/tasks/commands"
import type { BoardId, ColumnId, DocId, EntityId, ProjectId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import {
  addPerson,
  exitAs,
  type Person,
  runAs,
  setupWorkspace,
  system,
} from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let member: Person
let projectId: ProjectId
let boardId: BoardId

const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n%cascade body\n")
const body = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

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

const attach = (parentId: string, name: string) =>
  runAs(
    database,
    owner.actor,
  )(uploadFile.execute({ parentId: parentId as EntityId, name, content: new Blob([PDF_BYTES]) }))

/** A task with a comment, and a file attached to that comment. */
const taskWithCommentFile = async (title: string) => {
  const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title }))
  const comment = await runAs(
    database,
    owner.actor,
  )(createComment.execute({ taskId: task.id, body: body(`${title} note`) }))
  const file = await attach(comment.id, `${title}.pdf`)
  return { task, comment, file }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Member", "member")
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "CASC", name: "Cascade", visibility: "workspace" }))
  projectId = project.id as ProjectId
  boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
  await runAs(
    database,
    owner.actor,
  )(updateRetention.execute({ trailRetentionDays: 30, softDeleteRetentionDays: 1 }))
}, 60_000)

afterAll(() => database.drop())

describe("soft-deleting a task or doc", () => {
  test("hides the task's comments and their files", async () => {
    const { task, comment, file } = await taskWithCommentFile("Dropped")
    await runAs(database, owner.actor)(deleteTask.execute({ taskId: task.id }))

    const refs = await runAs(database, member.actor)(resolveEntities([comment.id as EntityId]))
    expect(refs[comment.id]?.deleted).toBe(true)
    const exit = await exitAs(database, member.actor)(openFile(file.id, "original"))
    expect(failureTag(exit)).toBe("NotFound")
  })

  test("hides the doc's comments and their files", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: projectId as EntityId, title: "Dropped doc" }))
    const docId = doc.id as DocId
    const comment = await runAs(
      database,
      owner.actor,
    )(createDocComment.execute({ docId, body: body("Doc note") }))
    const file = await attach(comment.id, "doc-note.pdf")
    await runAs(database, owner.actor)(deleteDoc.execute({ docId }))

    const refs = await runAs(database, member.actor)(resolveEntities([comment.id as EntityId]))
    expect(refs[comment.id]?.deleted).toBe(true)
    const exit = await exitAs(database, member.actor)(openFile(file.id, "original"))
    expect(failureTag(exit)).toBe("NotFound")
    const listed = await exitAs(database, member.actor)(listDocComments(docId))
    expect(failureTag(listed)).toBe("NotFound")
  })

  test("lets the purge remove the task once its deletion is past the window", async () => {
    const { task, comment, file } = await taskWithCommentFile("Expired")
    await runAs(database, owner.actor)(deleteTask.execute({ taskId: task.id }))
    // Age the delete: every row it stamped moves three days into the past together.
    await database.superuser`
      update entities set deleted_at = deleted_at - interval '3 days'
      where deleted_at = (select deleted_at from entities where id = ${task.id})`

    await runAs(database, system)(purgeSoftDeleted)

    for (const id of [task.id, comment.id, file.id]) {
      const rows = await database.superuser`select id from entities where id = ${id}`
      expect(rows.length).toBe(0)
    }
  })
})

describe("deleting a board or column", () => {
  test("a deleted board takes its tasks' comments and their files with it", async () => {
    const board = await runAs(
      database,
      owner.actor,
    )(createBoard.execute({ projectId, name: "Doomed board" }))
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: board.id as BoardId, title: "On the doomed board" }))
    const comment = await runAs(
      database,
      owner.actor,
    )(createComment.execute({ taskId: task.id, body: body("Board note") }))
    const file = await attach(comment.id, "board-note.pdf")

    await runAs(database, owner.actor)(deleteBoard.execute({ boardId: board.id as BoardId }))

    const [row] = await database.superuser`select deleted_at from entities where id = ${comment.id}`
    expect(row.deleted_at).not.toBeNull()
    const exit = await exitAs(database, member.actor)(openFile(file.id, "original"))
    expect(failureTag(exit)).toBe("NotFound")
  })

  test("a deleted column keeps the rows of its soft-deleted tasks", async () => {
    const column = await runAs(
      database,
      owner.actor,
    )(createColumn.execute({ boardId, name: "Short-lived", category: "todo" }))
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Deleted first", columnId: column.id as ColumnId }))
    await runAs(database, owner.actor)(deleteTask.execute({ taskId: task.id }))

    await runAs(
      database,
      owner.actor,
    )(deleteColumn.execute({ columnId: column.id as ColumnId, moveTasksTo: null }))

    const rows = await database.superuser`select column_id from tasks where id = ${task.id}`
    expect(rows.length).toBe(1)
    expect(rows[0].column_id).not.toBe(column.id)
  })

  test("tasks the caller cannot see do not block a column delete and move silently", async () => {
    await runAs(
      database,
      owner.actor,
    )(
      grantProjectAccess.execute({
        projectId,
        principalType: "user",
        principalId: member.userId,
        role: "manager",
      }),
    )
    const column = await runAs(
      database,
      owner.actor,
    )(createColumn.execute({ boardId, name: "Holds a secret", category: "todo" }))
    const secret = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Secret task", columnId: column.id as ColumnId }))
    await database.superuser`update entities set restricted = true where id = ${secret.id}`

    const exit = await exitAs(
      database,
      member.actor,
    )(deleteColumn.execute({ columnId: column.id as ColumnId, moveTasksTo: null }))
    expect(failureTag(exit)).toBe("success")

    const [row] = await database.superuser`
      select t.column_id, e.deleted_at from tasks t join entities e on e.id = t.id
      where t.id = ${secret.id}`
    expect(row.deleted_at).toBeNull()
    expect(row.column_id).not.toBe(column.id)
    const trail = await database.superuser`
      select 1 from trail_events where entity_id = ${secret.id} and action = 'task.moved'`
    expect(trail.length).toBe(1)
  })

  /** A new board on the project with every column but its first deleted. */
  const boardWithOneColumn = async (name: string) => {
    const board = await runAs(database, owner.actor)(createBoard.execute({ projectId, name }))
    const columns = await database.superuser<Array<{ id: ColumnId }>>`
      select id from board_columns where board_id = ${board.id} order by position collate "C"`
    for (const column of columns.slice(1)) {
      await runAs(database, owner.actor)(deleteColumn.execute({ columnId: column.id }))
    }
    return { boardId: board.id as BoardId, columnId: columns[0]!.id }
  }

  test("an empty last column is deleted and its soft-deleted tasks are purged", async () => {
    const { boardId: lastBoard, columnId } = await boardWithOneColumn("Emptied board")
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId: lastBoard, title: "Deleted before its column" }))
    const comment = await runAs(
      database,
      owner.actor,
    )(createComment.execute({ taskId: task.id, body: body("Gone too") }))
    const file = await attach(comment.id, "gone.pdf")
    await runAs(database, owner.actor)(deleteTask.execute({ taskId: task.id }))

    await runAs(database, owner.actor)(deleteColumn.execute({ columnId }))

    for (const id of [task.id, comment.id]) {
      const rows = await database.superuser`select id from entities where id = ${id}`
      expect(rows.length).toBe(0)
    }
    const [kept] = await database.superuser`
      select parent_id, deleted_at from entities where id = ${file.id}`
    expect(kept.parent_id).toBeNull()
    expect(kept.deleted_at).not.toBeNull()
    const purged = await database.superuser`
      select 1 from trail_events where action = 'entities.purged' and meta::text like ${`%${columnId}%`}`
    expect(purged.length).toBe(1)
  })

  test("a last column with live tasks refuses the same way whether the caller sees them", async () => {
    await runAs(
      database,
      owner.actor,
    )(
      grantProjectAccess.execute({
        projectId,
        principalType: "user",
        principalId: member.userId,
        role: "manager",
      }),
    )
    const attempt = async (hidden: boolean) => {
      const { boardId: lastBoard, columnId } = await boardWithOneColumn(`Busy ${hidden}`)
      const task = await runAs(
        database,
        owner.actor,
      )(createTask.execute({ boardId: lastBoard, title: "Still here" }))
      if (hidden) {
        await database.superuser`update entities set restricted = true where id = ${task.id}`
      }
      const exit = await exitAs(database, member.actor)(deleteColumn.execute({ columnId }))
      return Exit.isFailure(exit) ? JSON.stringify(Cause.squash(exit.cause)) : "success"
    }
    const visible = await attempt(false)
    expect(visible).toContain("ValidationError")
    expect(await attempt(true)).toBe(visible)
  })
})

describe("orphan cleanup", () => {
  test("marks a file whose deleted ancestor is above its parent", async () => {
    const { task, file } = await taskWithCommentFile("Legacy")
    // Only the task row is deleted, as deletes made before the cascade left it.
    await runAs(database, system)(softDeleteEntity(task.id as EntityId))

    await runAs(database, system)(cleanupOrphanedFiles)

    const [row] = await database.superuser`
      select unreferenced_at from files where id = ${file.id}`
    expect(row.unreferenced_at).not.toBeNull()
  })
})
