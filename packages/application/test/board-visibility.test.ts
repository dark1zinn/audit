import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createBoard,
  createProject,
  setBoardRestricted,
} from "@audit/application/projects/commands"
import {
  projectBoards,
  projectDetailFor,
  sidebarProjects,
} from "@audit/application/projects/queries"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask } from "@audit/application/tasks/commands"
import type { BoardId, ProjectId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person
let projectId: ProjectId
let secretBoardId: BoardId
let openBoardId: BoardId

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Member", "member")
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "BVIS", name: "Board visibility", visibility: "workspace" }))
  projectId = project.id as ProjectId
  // The project's first board becomes the restricted one, so it would also be the default board.
  secretBoardId = (await runAs(database, owner.actor)(defaultBoardId(projectId)))!
  await runAs(
    database,
    owner.actor,
  )(setBoardRestricted.execute({ boardId: secretBoardId, restricted: true }))
  for (const title of ["Secret one", "Secret two", "Secret three"]) {
    await runAs(database, owner.actor)(createTask.execute({ boardId: secretBoardId, title }))
  }
  const open = await runAs(
    database,
    owner.actor,
  )(createBoard.execute({ projectId, name: "Open board" }))
  openBoardId = open.id as BoardId
  await runAs(
    database,
    owner.actor,
  )(createTask.execute({ boardId: openBoardId, title: "Open one" }))
}, 60_000)

afterAll(() => database.drop())

describe("restricted boards in project reads", () => {
  test("the board list leaves out a board the caller cannot read", async () => {
    const boards = await runAs(database, member.actor)(projectBoards(projectId))
    expect(boards.map((board) => board.id)).toEqual([openBoardId])
    const ownerBoards = await runAs(database, owner.actor)(projectBoards(projectId))
    expect(ownerBoards.map((board) => board.id)).toEqual([secretBoardId, openBoardId])
  })

  test("the default board is the first board the caller can read", async () => {
    const sidebar = await runAs(database, member.actor)(sidebarProjects())
    const summary = sidebar.find((item) => item.id === projectId)
    expect(summary?.defaultBoardId).toBe(openBoardId)
  })

  test("project task counts include only tasks the caller can read", async () => {
    const detail = await runAs(database, member.actor)(projectDetailFor(projectId))
    expect(detail.defaultBoardId).toBe(openBoardId)
    expect(detail.taskCount).toBe(1)
    expect(detail.openTaskCount).toBe(1)
    const ownerDetail = await runAs(database, owner.actor)(projectDetailFor(projectId))
    expect(ownerDetail.taskCount).toBe(4)
  })
})
