import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createTeam } from "@audit/application/identity/commands"
import {
  archiveProject,
  createLabel,
  createProject,
  deleteLabel,
  deleteProject,
  restoreProject,
  updateLabel,
} from "@audit/application/projects/commands"
import { sidebarProjects } from "@audit/application/projects/queries"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask } from "@audit/application/tasks/commands"
import { listTasks } from "@audit/application/tasks/queries"
import type { BoardId, ProjectId, TaskId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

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

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
})

afterAll(() => database.drop())

describe("project soft delete and restore", () => {
  test("delete needs the typed key to match", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "LIFE", name: "Lifecycle" }))
    const exit = await exitAs(
      database,
      owner.actor,
    )(deleteProject.execute({ projectId: project.id as ProjectId, confirm: "WRONG" }))
    expect(failureTag(exit)).toBe("ValidationError")
  })

  test("a deleted project's tasks are hidden, and admin restore brings them back", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "GONE", name: "Gone" }))
    const projectId = project.id as ProjectId
    const boardId = (await runAs(database, owner.actor)(defaultBoardId(projectId))) as BoardId
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Kept" }))

    await runAs(database, owner.actor)(deleteProject.execute({ projectId, confirm: "GONE" }))

    const sidebar = await runAs(database, owner.actor)(sidebarProjects())
    expect(sidebar.map((item) => item.id)).not.toContain(projectId)
    const hidden = await exitAs(database, owner.actor)(listTasks(projectId, {}))
    expect(failureTag(hidden)).toBe("NotFound")

    await runAs(database, owner.actor)(restoreProject.execute({ projectId }))

    const restored = await runAs(database, owner.actor)(sidebarProjects())
    expect(restored.map((item) => item.id)).toContain(projectId)
    const board = await runAs(database, owner.actor)(listTasks(projectId, {}))
    const titles = board.groups.flatMap((group) => group.tasks.map((item) => item.id))
    expect(titles).toContain(task.id as TaskId)
  })

  test("creating a project with an existing key fails with Conflict", async () => {
    await runAs(database, owner.actor)(createProject.execute({ key: "DUPKEY", name: "First" }))
    const exit = await exitAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "DUPKEY", name: "Second" }))
    expect(failureTag(exit)).toBe("Conflict")
  })

  test("a project whose team slug is already taken fails with Conflict and creates nothing", async () => {
    await runAs(
      database,
      owner.actor,
    )(createTeam.execute({ name: "Slug owner", slug: "slug-team" }))
    const exit = await exitAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "SLUG", name: "Clashing" }))
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "Conflict",
      message: "A team with this slug already exists",
    })
    const sidebar = await runAs(database, owner.actor)(sidebarProjects())
    expect(sidebar.some((project) => project.key === "SLUG")).toBe(false)
  })
})

describe("labels", () => {
  test("renaming a label to a name the project already uses fails with Conflict", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "LBL", name: "Labels" }))
    const projectId = project.id as ProjectId
    await runAs(
      database,
      owner.actor,
    )(createLabel.execute({ projectId, name: "Bug", color: "#ff0000" }))
    const feature = await runAs(
      database,
      owner.actor,
    )(createLabel.execute({ projectId, name: "Feature", color: "#00ff00" }))
    const exit = await exitAs(
      database,
      owner.actor,
    )(updateLabel.execute({ labelId: feature.id, name: "Bug" }))
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "Conflict",
      message: "A label with this name already exists",
    })
  })

  test("a label of an archived project cannot be deleted", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "ARCL", name: "Archived labels" }))
    const projectId = project.id as ProjectId
    const label = await runAs(
      database,
      owner.actor,
    )(createLabel.execute({ projectId, name: "Kept", color: "#0000ff" }))
    await runAs(database, owner.actor)(archiveProject.execute({ projectId }))
    const exit = await exitAs(database, owner.actor)(deleteLabel.execute({ labelId: label.id }))
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "Forbidden",
      message: "This project is archived",
    })
  })
})
