import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createDoc,
  grantDocAccess,
  setDocProperties,
  setDocRestricted,
} from "@audit/application/docs/commands"
import { getDoc } from "@audit/application/docs/queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let member: Person
let viewer: Person
let docId: DocId
let hiddenId: DocId
let visibleId: DocId

const space = WORKSPACE_SPACE_ID as EntityId

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  viewer = await addPerson(database, owner, "Vic", "member")
  const asOwner = runAs(database, owner.actor)
  docId = (await asOwner(createDoc.execute({ parentId: space, title: "Spec" }))).id
  visibleId = (await asOwner(createDoc.execute({ parentId: space, title: "Roadmap" }))).id
  hiddenId = (await asOwner(createDoc.execute({ parentId: space, title: "Secret" }))).id
  await asOwner(setDocRestricted.execute({ docId: hiddenId, restricted: true }))
  await asOwner(setDocRestricted.execute({ docId, restricted: true }))
  for (const [person, role] of [
    [member, "editor"],
    [viewer, "viewer"],
  ] as const) {
    await asOwner(
      grantDocAccess.execute({ docId, principalType: "user", principalId: person.userId, role }),
    )
  }
}, 60_000)

afterAll(() => database.drop())

describe("typed doc properties", () => {
  test("stores every type and records the change on the trail", async () => {
    const properties = {
      status: { type: "text", value: "draft" },
      estimate: { type: "number", value: 3.5 },
      due: { type: "date", value: "2026-12-24" },
      approved: { type: "checkbox", value: false },
      aliases: { type: "list", value: ["spec", "design"] },
      related: { type: "link", value: visibleId as EntityId },
    } as const
    await runAs(database, member.actor)(setDocProperties.execute({ docId, properties }))
    const doc = await runAs(database, member.actor)(getDoc(docId))
    expect(doc.properties).toEqual(properties)
    const rows =
      await database.superuser`select meta from trail_events where entity_id = ${docId} and action = 'doc.properties'`
    expect(rows).toHaveLength(1)
  })

  test("rejects values that do not match their type", async () => {
    for (const properties of [
      { due: { type: "date", value: "next week" } },
      { estimate: { type: "number", value: "3" } },
      { odd: { type: "color", value: "red" } },
      { " leading space": { type: "text", value: "x" } },
      Object.fromEntries(
        Array.from({ length: 51 }, (_, i) => [`key ${i}`, { type: "checkbox", value: true }]),
      ),
    ]) {
      const exit = await exitAs(
        database,
        member.actor,
      )(setDocProperties.execute({ docId, properties: properties as never }))
      expect(failure(exit)).toMatchObject({ _tag: "ValidationError" })
    }
  })

  test("a link to a hidden item answers like a link to a missing one", async () => {
    const hidden = failure(
      await exitAs(
        database,
        member.actor,
      )(
        setDocProperties.execute({
          docId,
          properties: { related: { type: "link", value: hiddenId as EntityId } },
        }),
      ),
    )
    const missing = failure(
      await exitAs(
        database,
        member.actor,
      )(
        setDocProperties.execute({
          docId,
          properties: {
            related: { type: "link", value: "00000000-0000-7000-8000-00000000abcd" as EntityId },
          },
        }),
      ),
    )
    expect(hidden).toMatchObject({ _tag: "ValidationError" })
    expect(hidden).toEqual(missing)
  })

  test("viewers cannot change properties", async () => {
    const exit = await exitAs(
      database,
      viewer.actor,
    )(setDocProperties.execute({ docId, properties: {} }))
    expect(failure(exit)).toMatchObject({ _tag: "Forbidden" })
  })
})
