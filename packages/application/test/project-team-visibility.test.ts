import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { listTeamMembers, listTeams } from "@audit/application/identity/queries"
import { createProject } from "@audit/application/projects/commands"
import { resolveEntities } from "@audit/application/references"
import type { EntityId, ProjectId, TeamId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let member: Person
let guest: Person
let secretTeamId: TeamId
let openTeamId: TeamId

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

const teamOf = async (projectId: ProjectId) => {
  const teams = await runAs(database, owner.actor)(listTeams)
  return teams.find((team) => team.projectId === projectId)!.id
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Member", "member")
  guest = await addPerson(database, owner, "Guest", "guest")
  const secret = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "SECM", name: "Secret merger", visibility: "restricted" }))
  const open = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "OPEN", name: "Open work", visibility: "workspace" }))
  secretTeamId = await teamOf(secret.id as ProjectId)
  openTeamId = await teamOf(open.id as ProjectId)
}, 60_000)

afterAll(() => database.drop())

describe("a project's own team follows its project's visibility", () => {
  test("the team list leaves out teams of projects the caller cannot see", async () => {
    const memberTeams = await runAs(database, member.actor)(listTeams)
    expect(memberTeams.map((team) => team.id)).toContain(openTeamId)
    expect(memberTeams.map((team) => team.id)).not.toContain(secretTeamId)
    const guestTeams = await runAs(database, guest.actor)(listTeams)
    expect(guestTeams.map((team) => team.id)).not.toContain(openTeamId)
    expect(guestTeams.map((team) => team.id)).not.toContain(secretTeamId)
  })

  test("the members of a hidden project's team are not found", async () => {
    const exit = await exitAs(database, member.actor)(listTeamMembers(secretTeamId))
    expect(failureTag(exit)).toBe("NotFound")
    const visible = await runAs(database, member.actor)(listTeamMembers(openTeamId))
    expect(visible.map((row) => row.userId)).toContain(owner.userId)
  })

  test("references to a hidden project's team resolve as restricted", async () => {
    const refs = await runAs(
      database,
      member.actor,
    )(resolveEntities([secretTeamId, openTeamId] as Array<EntityId>))
    expect(refs[secretTeamId]).toEqual({ id: secretTeamId, restricted: true, deleted: false })
    expect(refs[openTeamId]?.restricted).toBe(false)
  })
})
