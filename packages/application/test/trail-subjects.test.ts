/**
 * Every change names its subject in the trail: the entity, its project and what changed. A row
 * holding only the command name cannot be attributed and drops out of project and entity filters.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { loadBoard } from "@audit/application/projects/board-read"
import {
  createLabel,
  createProject,
  deleteLabel,
  grantBoardAccess,
  moveColumn,
  revokeBoardAccess,
  updateLabel,
} from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import {
  bulkAssignTasks,
  bulkLabelTasks,
  createComment,
  createTask,
  deleteComment,
  linkTask,
  unlinkTask,
  updateComment,
} from "@audit/application/tasks/commands"
import type { BoardId, ProjectId } from "@audit/domain/ids"
import type { CurrentActor } from "@audit/domain/actor"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import type { Effect } from "effect"

interface TrailRowView {
  readonly action: string
  readonly entityId: string | null
  readonly entityType: string | null
  readonly projectId: string | null
  readonly diff: Record<string, unknown> | null
  readonly details: Record<string, unknown> | null
}

let database: TestDatabase
let owner: Person
let member: Person
let projectId: ProjectId
let boardId: BoardId

/** Runs `run` as the owner and returns the trail rows it wrote, oldest first. */
const trailOf = async <A, E>(effect: Effect.Effect<A, E, TestServices | CurrentActor>) => {
  const [{ seq }] = await database.superuser<
    [{ seq: number }]
  >`select coalesce(max(seq), 0)::int as seq from trail_events`
  const result = await runAs(database, owner.actor)(effect)
  const rows = await database.superuser<Array<TrailRowView>>`
    select action, entity_id as "entityId", entity_type as "entityType",
      project_id as "projectId", diff, meta->'details' as details
    from trail_events where seq > ${seq} order by seq`
  return { result, rows: [...rows] }
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "TRAIL", name: "Trail", visibility: "restricted" }))
  projectId = project.id as ProjectId
  boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
}, 60_000)

afterAll(() => database.drop())

describe("project changes name their subject", () => {
  test("board grants and revocations record the board, principal and role", async () => {
    const granted = await trailOf(
      grantBoardAccess.execute({
        boardId,
        principalType: "user",
        principalId: member.userId,
        role: "editor",
      }),
    )
    expect(granted.rows).toEqual([
      {
        action: "board.access_granted",
        entityId: boardId,
        entityType: "board",
        projectId,
        diff: null,
        details: { principalType: "user", principalId: member.userId, role: "editor" },
      },
    ])
    const revoked = await trailOf(
      revokeBoardAccess.execute({ boardId, principalType: "user", principalId: member.userId }),
    )
    expect(revoked.rows).toEqual([
      {
        action: "board.access_revoked",
        entityId: boardId,
        entityType: "board",
        projectId,
        diff: null,
        details: { principalType: "user", principalId: member.userId },
      },
    ])
  })

  test("moving a column records the board and the column", async () => {
    const board = await runAs(database, owner.actor)(loadBoard(boardId))
    const [first, second] = board.columns
    const moved = await trailOf(
      moveColumn.execute({ columnId: first!.id, afterColumnId: second!.id }),
    )
    expect(moved.rows).toEqual([
      {
        action: "column.moved",
        entityId: boardId,
        entityType: "board",
        projectId,
        diff: null,
        details: { columnId: first!.id, afterColumnId: second!.id },
      },
    ])
  })

  test("label changes record the project, the label and what changed", async () => {
    const created = await trailOf(createLabel.execute({ projectId, name: "Bug", color: "#ff0000" }))
    const labelId = created.result.id
    expect(created.rows).toEqual([
      {
        action: "label.created",
        entityId: projectId,
        entityType: "project",
        projectId,
        diff: null,
        details: { labelId, name: "Bug", color: "#ff0000" },
      },
    ])
    const updated = await trailOf(updateLabel.execute({ labelId, name: "Defect" }))
    expect(updated.rows).toEqual([
      {
        action: "label.updated",
        entityId: projectId,
        entityType: "project",
        projectId,
        diff: { name: ["Bug", "Defect"] },
        details: { labelId },
      },
    ])
    const deleted = await trailOf(deleteLabel.execute({ labelId }))
    expect(deleted.rows).toEqual([
      {
        action: "label.deleted",
        entityId: projectId,
        entityType: "project",
        projectId,
        diff: null,
        details: { labelId, name: "Defect" },
      },
    ])
  })
})

const body = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

describe("task changes name their subject", () => {
  test("linking and unlinking record the task, the target and the kind", async () => {
    const source = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "A" }))
    const target = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "B" }))
    const link = { taskId: source.id, targetId: target.id, kind: "blocks" } as const
    const linked = await trailOf(linkTask.execute(link))
    expect(linked.rows).toEqual([
      {
        action: "task.linked",
        entityId: source.id,
        entityType: "task",
        projectId,
        diff: null,
        details: { targetId: target.id, kind: "blocks" },
      },
    ])
    const unlinked = await trailOf(unlinkTask.execute(link))
    expect(unlinked.rows).toEqual([
      {
        action: "task.unlinked",
        entityId: source.id,
        entityType: "task",
        projectId,
        diff: null,
        details: { targetId: target.id, kind: "blocks" },
      },
    ])
  })

  test("bulk assign and bulk label record each task with its before and after", async () => {
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "C" }))
    const label = await runAs(
      database,
      owner.actor,
    )(createLabel.execute({ projectId, name: "Bulk", color: "#00ff00" }))
    const assigned = await trailOf(
      bulkAssignTasks.execute({ taskIds: [task.id], add: [owner.userId], remove: [] }),
    )
    expect(assigned.rows).toEqual([
      {
        action: "task.assignees_changed",
        entityId: task.id,
        entityType: "task",
        projectId,
        diff: { assignees: [[], [owner.userId]] },
        details: null,
      },
    ])
    const labelled = await trailOf(
      bulkLabelTasks.execute({ taskIds: [task.id], add: [label.id], remove: [] }),
    )
    expect(labelled.rows).toEqual([
      {
        action: "task.labels_changed",
        entityId: task.id,
        entityType: "task",
        projectId,
        diff: { labels: [[], [label.id]] },
        details: null,
      },
    ])
  })

  test("editing, resolving and deleting a comment record the comment", async () => {
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "D" }))
    const comment = await runAs(
      database,
      owner.actor,
    )(createComment.execute({ taskId: task.id, body: body("First") }))
    const edited = await trailOf(
      updateComment.execute({ commentId: comment.id, body: body("Second"), resolved: true }),
    )
    expect(edited.rows).toEqual([
      {
        action: "comment.updated",
        entityId: comment.id,
        entityType: "comment",
        projectId,
        diff: null,
        details: { taskKey: task.key, edited: true, resolved: true },
      },
    ])
    const deleted = await trailOf(deleteComment.execute({ commentId: comment.id }))
    expect(deleted.rows).toEqual([
      {
        action: "comment.deleted",
        entityId: comment.id,
        entityType: "comment",
        projectId,
        diff: null,
        details: { taskKey: task.key },
      },
    ])
  })
})
