/**
 * Every change names its subject in the trail: the entity, its project and what changed. A row
 * holding only the command name cannot be attributed and drops out of project and entity filters.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createCalendar,
  createEvent,
  importIcs,
  rsvp,
  updateEvent,
} from "@audit/application/calendar/commands"
import * as Command from "@audit/application/command"
import {
  addReaction,
  createChannel,
  joinChannel,
  leaveChannel,
  postMessage,
  removeReaction,
} from "@audit/application/chat/commands"
import {
  createDoc,
  grantDocAccess,
  renameDoc,
  revokeDocAccess,
  setDocIcon,
  setDocRestricted,
  setDocReview,
} from "@audit/application/docs/commands"
import { createDocComment, updateDocComment } from "@audit/application/docs/comments"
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
import type { EventInput } from "@audit/domain/calendar/schema"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { BoardId, CalendarId, EntityId, ProjectId } from "@audit/domain/ids"
import type { Actor, CurrentActor } from "@audit/domain/actor"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Schema } from "effect"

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

/** Runs `effect` (as the owner by default) and returns the trail rows it wrote, oldest first. */
const trailOf = async <A, E>(
  effect: Effect.Effect<A, E, TestServices | CurrentActor>,
  actor: Actor = owner.actor,
) => {
  const [{ seq }] = await database.superuser<
    [{ seq: number }]
  >`select coalesce(max(seq), 0)::int as seq from trail_events`
  const result = await runAs(database, actor)(effect)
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

const eventInput = (calendarId: CalendarId, overrides: Partial<EventInput> = {}): EventInput => ({
  calendarId,
  title: "Standup",
  startsAt: new Date("2026-03-02T10:00:00Z"),
  endsAt: new Date("2026-03-02T10:30:00Z"),
  allDay: false,
  timezone: "UTC",
  rrule: "FREQ=WEEKLY;COUNT=4",
  location: "",
  description: null,
  attendees: [],
  reminders: [],
  ...overrides,
})

const projectCalendar = async () =>
  (
    await runAs(
      database,
      owner.actor,
    )(createCalendar.execute({ name: "Releases", color: "#336699", teamId: null, projectId }))
  ).id

describe("calendar changes name their subject", () => {
  test("a project calendar's creation carries its project", async () => {
    const created = await trailOf(
      createCalendar.execute({ name: "Planning", color: "#336699", teamId: null, projectId }),
    )
    expect(created.rows).toContainEqual({
      action: "calendar.created",
      entityId: created.result.id,
      entityType: "calendar",
      projectId,
      diff: null,
      details: { name: "Planning" },
    })
  })

  test("event updates record the event and what changed in every scope", async () => {
    const calendarId = await projectCalendar()
    const create = (overrides: Partial<EventInput> = {}) =>
      runAs(database, owner.actor)(createEvent.execute(eventInput(calendarId, overrides)))

    const single = await create({ title: "Single", rrule: null })
    const renamed = await trailOf(
      updateEvent.execute({
        eventId: single.eventId,
        patch: { scope: "all", title: "Renamed", version: single.version },
      }),
    )
    expect(renamed.rows).toEqual([
      {
        action: "event.updated",
        entityId: single.eventId,
        entityType: "event",
        projectId,
        diff: { title: ["Single", "Renamed"] },
        details: { scope: "single" },
      },
    ])

    const all = await create()
    const moved = await trailOf(
      updateEvent.execute({
        eventId: all.eventId,
        patch: { scope: "all", location: "Room 1", version: all.version },
      }),
    )
    expect(moved.rows).toEqual([
      {
        action: "event.updated",
        entityId: all.eventId,
        entityType: "event",
        projectId,
        diff: { location: ["", "Room 1"] },
        details: {
          scope: "all",
          seriesId: all.eventId,
          occurrenceStart: "2026-03-02T10:00:00.000Z",
        },
      },
    ])

    for (const scope of ["this", "following"] as const) {
      const series = await create()
      const occurrenceStart = new Date("2026-03-09T10:00:00Z")
      const changed = await trailOf(
        updateEvent.execute({
          eventId: series.eventId,
          patch: {
            scope,
            occurrenceStart,
            startsAt: new Date("2026-03-09T11:00:00Z"),
            endsAt: new Date("2026-03-09T11:30:00Z"),
            version: series.version,
          },
        }),
      )
      expect(changed.rows).toHaveLength(1)
      expect(changed.rows[0]).toMatchObject({
        action: "event.updated",
        entityType: "event",
        projectId,
        diff: {
          startsAt: ["2026-03-09T10:00:00.000Z", "2026-03-09T11:00:00.000Z"],
          endsAt: ["2026-03-09T10:30:00.000Z", "2026-03-09T11:30:00.000Z"],
        },
        details: { scope, seriesId: series.eventId, occurrenceStart: "2026-03-09T10:00:00.000Z" },
      })
      // The change lands on a new row: the occurrence's override, or the split-off series.
      expect(changed.rows[0]!.entityId).toEqual(expect.any(String))
      expect(changed.rows[0]!.entityId).not.toBe(series.eventId)
    }
  })

  test("an RSVP records the event and the response", async () => {
    const calendarId = await projectCalendar()
    const event = await runAs(
      database,
      owner.actor,
    )(
      createEvent.execute(
        eventInput(calendarId, {
          rrule: null,
          attendees: [{ principalType: "user", principalId: owner.userId }],
        }),
      ),
    )
    const answered = await trailOf(rsvp.execute({ eventId: event.eventId, response: "accepted" }))
    expect(answered.rows).toEqual([
      {
        action: "event.rsvp_changed",
        entityId: event.eventId,
        entityType: "event",
        projectId,
        diff: null,
        details: { response: "accepted" },
      },
    ])
  })

  test("an ICS import records the calendar and the number of events", async () => {
    const calendarId = await projectCalendar()
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//test//EN",
      "BEGIN:VEVENT",
      "UID:trail-1@test",
      "DTSTAMP:20260301T000000Z",
      "DTSTART:20260310T100000Z",
      "DTEND:20260310T110000Z",
      "SUMMARY:Imported",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n")
    const imported = await trailOf(importIcs.execute({ calendarId, ics }))
    expect(imported.rows).toEqual([
      {
        action: "calendar.imported",
        entityId: calendarId,
        entityType: "calendar",
        projectId,
        diff: null,
        details: { imported: 1 },
      },
    ])
  })
})

describe("chat changes name their subject", () => {
  test("joining, reacting and leaving record the channel or the message", async () => {
    const channel = await runAs(
      database,
      owner.actor,
    )(createChannel.execute({ name: "trail-room", kind: "public" }))
    const joined = await trailOf(joinChannel.execute({ channelId: channel.id }), member.actor)
    expect(joined.rows).toEqual([
      {
        action: "channel.joined",
        entityId: channel.id,
        entityType: "channel",
        projectId: null,
        diff: null,
        details: null,
      },
    ])
    const message = await runAs(
      database,
      owner.actor,
    )(postMessage.execute({ channelId: channel.id, body: body("Hello") }))
    const reaction = { messageId: message.id, emoji: "👍" }
    const reacted = await trailOf(addReaction.execute(reaction), member.actor)
    expect(reacted.rows).toEqual([
      {
        action: "message.reacted",
        entityId: message.id,
        entityType: "message",
        projectId: null,
        diff: null,
        details: { channelId: channel.id, emoji: "👍" },
      },
    ])
    const unreacted = await trailOf(removeReaction.execute(reaction), member.actor)
    expect(unreacted.rows).toEqual([
      {
        action: "message.unreacted",
        entityId: message.id,
        entityType: "message",
        projectId: null,
        diff: null,
        details: { channelId: channel.id, emoji: "👍" },
      },
    ])
    const left = await trailOf(leaveChannel.execute({ channelId: channel.id }), member.actor)
    expect(left.rows).toEqual([
      {
        action: "channel.left",
        entityId: channel.id,
        entityType: "channel",
        projectId: null,
        diff: null,
        details: null,
      },
    ])
  })
})

describe("doc changes name their subject", () => {
  test("editing and resolving a doc comment records the comment", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title: "Notes" }))
    const comment = await runAs(
      database,
      owner.actor,
    )(createDocComment.execute({ docId: doc.id, body: body("First") }))
    const edited = await trailOf(
      updateDocComment.execute({ commentId: comment.id, body: body("Second"), resolved: true }),
    )
    expect(edited.rows).toEqual([
      {
        action: "doc.comment.update",
        entityId: comment.id,
        entityType: "comment",
        projectId: null,
        diff: null,
        details: { docId: doc.id, edited: true, resolved: true },
      },
    ])
  })

  test("doc grants and revocations record the principal", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title: "Shared plan" }))
    const granted = await trailOf(
      grantDocAccess.execute({
        docId: doc.id,
        principalType: "user",
        principalId: member.userId,
        role: "editor",
      }),
    )
    expect(granted.rows.map((row) => [row.action, row.details])).toEqual([
      ["doc.access.grant", { principalType: "user", principalId: member.userId, role: "editor" }],
    ])
    const revoked = await trailOf(
      revokeDocAccess.execute({ docId: doc.id, principalType: "user", principalId: member.userId }),
    )
    expect(revoked.rows.map((row) => [row.action, row.details])).toEqual([
      ["doc.access.revoke", { principalType: "user", principalId: member.userId }],
    ])
  })

  test("renaming, restricting and setting a doc's icon and review record what changed", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title: "Draft" }))
    expect(await diffOf(renameDoc.execute({ docId: doc.id, title: "Final" }))).toEqual([
      ["doc.rename", { title: ["Draft", "Final"] }],
    ])
    expect(await diffOf(setDocRestricted.execute({ docId: doc.id, restricted: true }))).toEqual([
      ["doc.restrict", { restricted: [false, true] }],
    ])
    expect(await diffOf(setDocIcon.execute({ docId: doc.id, icon: "📘" }))).toEqual([
      ["doc.icon", { icon: [null, "📘"] }],
    ])
    expect(
      await diffOf(
        setDocReview.execute({ docId: doc.id, reviewEveryDays: 30, ownerUserId: member.userId }),
      ),
    ).toEqual([
      ["doc.review", { reviewEveryDays: [null, 30], ownerUserId: [owner.userId, member.userId] }],
    ])
  })
})

/** The action and diff of each trail row `effect` writes, as the owner. */
const diffOf = async <A, E>(effect: Effect.Effect<A, E, TestServices | CurrentActor>) =>
  (await trailOf(effect)).rows.map((row) => [row.action, row.diff])

describe("the test kit's trail guard", () => {
  test("fails a command whose only trail row is the anonymous fallback", async () => {
    const silent = Command.make("guard.silent", {
      input: Schema.Struct({}),
      output: Schema.Void,
      authorize: () => Effect.void,
      run: () => Effect.void,
    })
    const exit = await exitAs(database, owner.actor)(silent.execute({}))
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
      'Trail row "guard.silent" names no subject',
    )
  })
})
