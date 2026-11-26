import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { loadBoard } from "@audit/application/projects/board-read"
import {
  createLabel,
  createProject,
  deleteColumn,
  deleteLabel,
  moveColumn,
  updateColumn,
  updateLabel,
} from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import {
  createComment,
  createTask,
  deleteComment,
  updateComment,
} from "@audit/application/tasks/commands"
import type { CurrentActor } from "@audit/domain/actor"
import type { ColumnId, CommentId, LabelId, ProjectId, TaskId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, type Effect, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let outsider: Person
let columnId: ColumnId
let labelId: LabelId
let commentId: CommentId

const body = {
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "secret" }] }],
}

/** The typed failure as plain data, or the outcome's kind. */
const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) => JSON.parse(JSON.stringify(error)) as unknown),
        Option.getOrElse(() => "defect"),
      )
    : "success"

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  outsider = await addPerson(database, owner, "Outsider", "member")
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "HID", name: "Hidden", visibility: "restricted" }))
  const projectId = project.id as ProjectId
  const boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
  const board = await runAs(database, owner.actor)(loadBoard(boardId))
  columnId = board.columns[0]!.id as ColumnId
  const label = await runAs(
    database,
    owner.actor,
  )(createLabel.execute({ projectId, name: "Secret", color: "#ff0000" }))
  labelId = label.id as LabelId
  const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Secret" }))
  const comment = await runAs(
    database,
    owner.actor,
  )(createComment.execute({ taskId: task.id as TaskId, body }))
  commentId = comment.id as CommentId
}, 60_000)

afterAll(() => database.drop())

/** Runs `attempt` as the outsider on the hidden id and on a missing one. */
const probe = async <Id extends string>(
  entity: string,
  hiddenId: Id,
  attempt: (id: Id) => Effect.Effect<unknown, unknown, TestServices | CurrentActor>,
) => {
  const missingId = crypto.randomUUID() as Id
  const hidden = await exitAs(database, outsider.actor)(attempt(hiddenId))
  const missing = await exitAs(database, outsider.actor)(attempt(missingId))
  expect(failure(hidden)).toEqual({ _tag: "NotFound", entity, id: hiddenId })
  expect(failure(missing)).toEqual({ _tag: "NotFound", entity, id: missingId })
}

describe("a column, label or comment the caller cannot see answers like a missing one", () => {
  test("columns", async () => {
    await probe("column", columnId, (id) => updateColumn.execute({ columnId: id, name: "x" }))
    await probe("column", columnId, (id) =>
      moveColumn.execute({ columnId: id, afterColumnId: null }),
    )
    await probe("column", columnId, (id) => deleteColumn.execute({ columnId: id }))
  })

  test("labels", async () => {
    await probe("label", labelId, (id) => updateLabel.execute({ labelId: id, name: "x" }))
    await probe("label", labelId, (id) => deleteLabel.execute({ labelId: id }))
  })

  test("task comments", async () => {
    await probe("comment", commentId, (id) => updateComment.execute({ commentId: id, body }))
    await probe("comment", commentId, (id) =>
      updateComment.execute({ commentId: id, resolved: true }),
    )
    await probe("comment", commentId, (id) => deleteComment.execute({ commentId: id }))
  })
})
