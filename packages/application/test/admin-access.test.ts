import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { accessItem, accessPerson } from "@audit/application/admin/queries"
import { createCalendar, createEvent } from "@audit/application/calendar/commands"
import { createChannel, openDm } from "@audit/application/chat/commands"
import { createTeam, setTeamMember } from "@audit/application/identity/commands"
import {
  createBoard,
  createProject,
  grantBoardAccess,
  grantProjectAccess,
  setBoardRestricted,
} from "@audit/application/projects/commands"
import type { BoardId, EntityId, ProjectId, TeamId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let ana: Person
let guest: Person
let projectId: ProjectId
let boardId: BoardId
let teamId: TeamId

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  ana = await addPerson(database, owner, "Ana", "member")
  guest = await addPerson(database, owner, "Guest", "guest")
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "ACCESS", name: "Access", visibility: "workspace" }))
  projectId = project.id as ProjectId
  const board = await runAs(
    database,
    owner.actor,
  )(createBoard.execute({ projectId, name: "Review" }))
  boardId = board.id
}, 60_000)

afterAll(() => database.drop())

describe("access review", () => {
  test("a project grant is inherited by an unrestricted board", async () => {
    await runAs(
      database,
      owner.actor,
    )(
      grantProjectAccess.execute({
        projectId,
        principalType: "user",
        principalId: ana.userId,
        role: "viewer",
      }),
    )
    const item = await runAs(database, owner.actor)(accessItem(boardId))
    expect(item.restricted).toBe(false)
    expect(item.grants).toContainEqual(
      expect.objectContaining({
        entityId: projectId,
        principalType: "user",
        principalId: ana.userId,
        source: "inherited",
      }),
    )
  })

  test("a grant on the board itself is explained as direct", async () => {
    await runAs(
      database,
      owner.actor,
    )(
      grantBoardAccess.execute({
        boardId,
        principalType: "user",
        principalId: ana.userId,
        role: "editor",
      }),
    )
    const item = await runAs(database, owner.actor)(accessItem(boardId))
    expect(item.grants).toContainEqual(
      expect.objectContaining({
        entityId: boardId,
        principalType: "user",
        principalId: ana.userId,
        role: "editor",
        source: "direct",
      }),
    )
  })

  test("a team grant is explained as team, for the item and for the person", async () => {
    const team = await runAs(
      database,
      owner.actor,
    )(createTeam.execute({ name: "Design", slug: "design" }))
    teamId = team
    await runAs(
      database,
      owner.actor,
    )(setTeamMember.execute({ teamId, userId: ana.userId, role: "member" }))
    await runAs(
      database,
      owner.actor,
    )(
      grantBoardAccess.execute({
        boardId,
        principalType: "team",
        principalId: teamId,
        role: "commenter",
      }),
    )

    const item = await runAs(database, owner.actor)(accessItem(boardId))
    expect(item.grants).toContainEqual(
      expect.objectContaining({
        entityId: boardId,
        principalType: "team",
        principalId: teamId,
        source: "team",
      }),
    )

    const person = await runAs(database, owner.actor)(accessPerson(ana.userId))
    expect(person.grants).toContainEqual(
      expect.objectContaining({
        entityId: boardId,
        principalType: "team",
        principalId: teamId,
        source: "team",
      }),
    )
  })

  test("a workspace role grant is explained as role, and the person's role is reported", async () => {
    await runAs(
      database,
      owner.actor,
    )(
      grantBoardAccess.execute({
        boardId,
        principalType: "role",
        principalId: "guest",
        role: "viewer",
      }),
    )

    const item = await runAs(database, owner.actor)(accessItem(boardId))
    expect(item.grants).toContainEqual(
      expect.objectContaining({
        entityId: boardId,
        principalType: "role",
        principalRole: "guest",
        source: "role",
      }),
    )

    const person = await runAs(database, owner.actor)(accessPerson(guest.userId))
    expect(person.workspaceRole).toBe("guest")
    expect(person.grants).toContainEqual(
      expect.objectContaining({ entityId: boardId, principalType: "role", source: "role" }),
    )
  })

  test("a restricted board stops the project grant from flowing down", async () => {
    await runAs(database, owner.actor)(setBoardRestricted.execute({ boardId, restricted: true }))
    const item = await runAs(database, owner.actor)(accessItem(boardId))
    expect(item.restricted).toBe(true)
    expect(item.grants.some((grant) => grant.source === "inherited")).toBe(false)
    expect(item.grants.some((grant) => grant.source === "direct")).toBe(true)
  })

  test("a person's review explains container, team and restricted paths", async () => {
    const person = await runAs(database, owner.actor)(accessPerson(ana.userId))
    expect(person.grants).toContainEqual(
      expect.objectContaining({
        entityId: projectId,
        principalType: "user",
        scope: "container",
        restricted: false,
        restrictedChildren: 1,
        teamName: null,
      }),
    )
    expect(person.grants).toContainEqual(
      expect.objectContaining({
        entityId: boardId,
        principalType: "team",
        teamName: "Design",
        scope: "own",
        restricted: true,
        restrictedChildren: 0,
      }),
    )
  })

  test("inspecting an item or a person leaves an audit entry for each", async () => {
    await runAs(database, owner.actor)(accessItem(boardId))
    await runAs(database, owner.actor)(accessPerson(guest.userId))
    const rows = await database.superuser`
      select entity_id from trail_events
      where action = 'admin.access_inspected' and actor_id = ${owner.userId}`
    const ids = rows.map((row: { entity_id: string }) => row.entity_id)
    expect(ids).toContain(boardId)
    expect(ids).toContain(guest.userId)
  })

  test("DMs, private channels and personal calendars stay out of the review", async () => {
    const dm = await runAs(database, ana.actor)(openDm.execute({ userIds: [guest.userId] }))
    const group = await runAs(
      database,
      ana.actor,
    )(openDm.execute({ userIds: [guest.userId, owner.userId] }))
    const channel = await runAs(
      database,
      ana.actor,
    )(createChannel.execute({ name: "ana-private", kind: "private" }))
    const calendar = await runAs(
      database,
      ana.actor,
    )(createCalendar.execute({ name: "Ana personal", color: "#336699" }))
    const hidden = [dm.id, channel.id, calendar.id] as ReadonlyArray<string>

    for (const entityId of hidden) {
      const exit = await exitAs(database, owner.actor)(accessItem(entityId as EntityId))
      const tag = Exit.isFailure(exit)
        ? Cause.findErrorOption(exit.cause).pipe(
            Option.map((error) => error._tag),
            Option.getOrElse(() => "defect"),
          )
        : "success"
      expect(tag).toBe("NotFound")
    }
    // The owner is in the group DM, so it is theirs to review.
    const own = await runAs(database, owner.actor)(accessItem(group.id as EntityId))
    expect(own.entityId).toBe(group.id)

    const person = await runAs(database, owner.actor)(accessPerson(ana.userId))
    const reached = person.grants.map((grant) => grant.entityId as string)
    for (const entityId of hidden) expect(reached).not.toContain(entityId)
    expect(reached).toContain(group.id)
  })

  test("an item reached through an invite does not reveal the calendar above it", async () => {
    const bob = await addPerson(database, owner, "Bob", "admin")
    const sharee = await addPerson(database, owner, "Sharee", "member")
    const calendar = await runAs(
      database,
      ana.actor,
    )(createCalendar.execute({ name: "Ana secret calendar", color: "#336699" }))
    await database.superuser`
      insert into access_entries (resource_id, principal_type, principal_id, role)
      values (${calendar.id}, 'user', ${sharee.userId}, 'editor')`
    const event = await runAs(
      database,
      ana.actor,
    )(
      createEvent.execute({
        calendarId: calendar.id,
        title: "Dentist",
        startsAt: new Date("2026-04-01T10:00:00Z"),
        endsAt: new Date("2026-04-01T11:00:00Z"),
        allDay: false,
        timezone: "UTC",
        rrule: null,
        location: "",
        description: null,
        attendees: [{ principalType: "user", principalId: bob.userId }],
        reminders: [],
      }),
    )
    const item = await runAs(database, bob.actor)(accessItem(event.eventId as EntityId))
    expect(item.grants.map((grant) => grant.entityId as string)).not.toContain(calendar.id)
    expect(item.grants.map((grant) => grant.entityTitle)).not.toContain("Ana secret calendar")
    expect(item.effective.map((entry) => entry.userId)).toEqual([bob.userId])
  })

  test("inspecting a hidden item leaves no audit entry", async () => {
    const calendar = await runAs(
      database,
      ana.actor,
    )(createCalendar.execute({ name: "Ana hidden", color: "#336699" }))
    const exit = await exitAs(database, owner.actor)(accessItem(calendar.id as EntityId))
    expect(Exit.isFailure(exit)).toBe(true)
    const rows = await database.superuser`
      select 1 from trail_events
      where action = 'admin.access_inspected' and entity_id = ${calendar.id}`
    expect(rows).toHaveLength(0)
  })
})
