import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  assignTaskRequest,
  createTaskRequest,
  docEditRequest,
  draftMessageRequest,
  moveTaskRequest,
  updateTaskRequest,
} from "@audit/application/ai/tool-commands"
import type { ProposalPreview } from "@audit/application/ai/proposals"
import { createChannel } from "@audit/application/chat/commands"
import { createTask } from "@audit/application/tasks/commands"
import { deleteDoc, importDoc, setDocRestricted } from "@audit/application/docs/commands"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import type { Actor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { ColumnId, DocId, EntityId, ProjectId, TaskId, UserId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit } from "effect"

let database: TestDatabase
let owner: Person
let memberAi: Actor
let member: Person

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success"
  const error = Cause.squash(exit.cause) as { readonly _tag?: string; readonly message?: string }
  return `${error._tag}:${error.message}`
}

const importAs = (title: string) =>
  runAs(
    database,
    owner.actor,
  )(
    importDoc.execute({
      parentId: WORKSPACE_SPACE_ID as EntityId,
      markdown: `# ${title}\n\nSecret body of ${title}.`,
      title,
    }),
  )

const firstColumn = async (projectKey: string, restricted: boolean) => {
  const project = await runAs(
    database,
    owner.actor,
  )(
    createProject.execute({
      key: projectKey,
      name: projectKey,
      visibility: restricted ? "restricted" : "workspace",
    }),
  )
  const boardId = (await runAs(database, owner.actor)(defaultBoardId(project.id as ProjectId)))!
  const [row] = await database.superuser<Array<{ id: string }>>`
    select id from board_columns where board_id = ${boardId} order by position limit 1`
  return { boardId, columnId: row!.id as ColumnId }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  memberAi = { _tag: "ai", onBehalfOf: member.userId, role: member.role }
}, 60_000)

afterAll(() => database.drop())

describe("propose_doc_edit", () => {
  test("answers NotFound for a doc the user cannot see, without reading its text", async () => {
    const doc = await importAs("Restricted plan")
    const docId = doc.id as DocId
    await runAs(database, owner.actor)(setDocRestricted.execute({ docId, restricted: true }))

    const hidden = await exitAs(database, memberAi)(docEditRequest({ docId, markdown: "x" }))
    const missing = await exitAs(
      database,
      memberAi,
    )(docEditRequest({ docId: crypto.randomUUID(), markdown: "x" }))

    expect(failureTag(hidden)).toStartWith("NotFound:")
    expect(failureTag(missing)).toStartWith("NotFound:")
  })

  test("answers NotFound for a deleted doc", async () => {
    const doc = await importAs("Deleted plan")
    const docId = doc.id as DocId
    await runAs(database, owner.actor)(deleteDoc.execute({ docId }))

    const exit = await exitAs(database, owner.actor)(docEditRequest({ docId, markdown: "x" }))
    expect(failureTag(exit)).toStartWith("NotFound:")
  })

  test("still previews a visible doc", async () => {
    const doc = await importAs("Open plan")
    const draft = await runAs(
      database,
      memberAi,
    )(docEditRequest({ docId: doc.id as DocId, markdown: "# Open plan\n\nNew." }))
    expect(JSON.stringify(draft.preview)).toContain("Secret body of Open plan.")
  })

  test("refuses Markdown over the doc size limit before parsing it", async () => {
    const doc = await importAs("Large plan")
    const exit = await exitAs(
      database,
      memberAi,
    )(docEditRequest({ docId: doc.id as DocId, markdown: "a".repeat(1024 * 1024 + 1) }))
    expect(failureTag(exit)).toBe("ValidationError:document is too large")
  })
})

describe("create_task", () => {
  test("treats a column on a board the user cannot see as unknown", async () => {
    const { columnId } = await firstColumn("HID", true)
    const exit = await exitAs(database, memberAi)(createTaskRequest({ columnId, title: "Leak" }))
    expect(failureTag(exit)).toBe("ValidationError:Unknown column")
  })

  test("treats a column on a deleted board as unknown", async () => {
    const { boardId, columnId } = await firstColumn("GON", false)
    await database.superuser`update entities set deleted_at = now() where id = ${boardId}`
    const exit = await exitAs(database, owner.actor)(createTaskRequest({ columnId, title: "Gone" }))
    expect(failureTag(exit)).toBe("ValidationError:Unknown column")
  })

  test("still drafts a task on a visible column", async () => {
    const { columnId } = await firstColumn("VIS", false)
    const draft = await runAs(database, memberAi)(createTaskRequest({ columnId, title: "Fine" }))
    expect(draft.command).toBe("task.create")
  })
})

const fieldsOf = (draft: { readonly preview: ProposalPreview }) =>
  Object.fromEntries(draft.preview.fields.map((field) => [field.label, field.value]))

describe("previews name the target", () => {
  test("move_task names the task and the destination column", async () => {
    const { boardId } = await firstColumn("MOV", false)
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Ship the release" }))
    const [last] = await database.superuser<Array<{ id: string; name: string }>>`
      select id, name from board_columns where board_id = ${boardId} order by position desc limit 1`
    const draft = await runAs(
      database,
      memberAi,
    )(moveTaskRequest({ taskId: task.id as TaskId, columnId: last!.id as ColumnId }))
    expect(fieldsOf(draft)).toMatchObject({
      Task: `${task.key} Ship the release`,
      Column: `Board / ${last!.name}`,
    })
    expect(draft.preview.summary).toContain(task.key)
  })

  test("assign_task names people instead of ids", async () => {
    const { boardId } = await firstColumn("ASG", false)
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Review" }))
    const draft = await runAs(
      database,
      memberAi,
    )(assignTaskRequest({ taskId: task.id as TaskId, assignees: [member.userId as UserId] }))
    expect(fieldsOf(draft).Assignees).toBe("Mia")
    expect(JSON.stringify(draft.preview)).not.toContain(member.userId)
  })

  test("draft_message names the channel", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(createChannel.execute({ name: "announcements", kind: "public" }))
    const draft = await runAs(
      database,
      memberAi,
    )(draftMessageRequest({ channelId: channel.id, text: "Hello all" }))
    expect(fieldsOf(draft).Channel).toBe("#announcements")
  })

  test("a task or channel the user cannot see is unknown, not named", async () => {
    const { boardId } = await firstColumn("SEC", true)
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Hidden work" }))
    const channel = await runAs(
      database,
      owner.actor,
    )(createChannel.execute({ name: "board-room", kind: "private" }))

    const update = await exitAs(
      database,
      memberAi,
    )(updateTaskRequest({ taskId: task.id as TaskId, title: "Renamed" }))
    const message = await exitAs(
      database,
      memberAi,
    )(draftMessageRequest({ channelId: channel.id, text: "hi" }))
    expect(failureTag(update)).toBe("ValidationError:Unknown task")
    expect(failureTag(message)).toBe("ValidationError:Unknown channel")
  })
})
