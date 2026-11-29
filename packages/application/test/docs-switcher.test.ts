import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, importDoc, setDocRestricted } from "@audit/application/docs/commands"
import { createProject } from "@audit/application/projects/commands"
import { switchDocs } from "@audit/application/search/queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person
let roadmap: DocId
let secret: DocId
let hiddenProjectDoc: DocId
let planning: DocId

const space = WORKSPACE_SPACE_ID as EntityId

const switchAs = (person: Person, q: string) => runAs(database, person.actor)(switchDocs({ q }))

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  const as = runAs(database, owner.actor)

  roadmap = (await as(createDoc.execute({ parentId: space, title: "Quarterly roadmap" }))).id
  secret = (await as(createDoc.execute({ parentId: space, title: "Quarterly secrets" }))).id
  await as(setDocRestricted.execute({ docId: secret, restricted: true }))
  const hidden = await as(
    createProject.execute({ key: "HIDE", name: "Hidden", visibility: "restricted" }),
  )
  hiddenProjectDoc = (
    await as(
      importDoc.execute({
        parentId: hidden.id as EntityId,
        title: "Quarterly hidden",
        markdown: "# Quarterly forecast\n\nNumbers.",
      }),
    )
  ).id
  planning = (
    await as(
      importDoc.execute({
        parentId: space,
        title: "Planning",
        markdown: "# Intro\n\n## Quarterly forecast\n\nText.",
      }),
    )
  ).id
  await database.superuser`update docs set aliases = array['Q-plan'] where id = ${roadmap}`
  await database.superuser`update docs set aliases = array['Zebra memo'] where id = ${secret}`
}, 60_000)

afterAll(() => database.drop())

describe("doc quick switcher", () => {
  test("finds titles, aliases and headings, best match first", async () => {
    const byTitle = await switchAs(member, "quarterly roadmap")
    expect(byTitle[0]).toMatchObject({ docId: roadmap, match: "title", text: "Quarterly roadmap" })

    const byAlias = await switchAs(member, "q-plan")
    expect(byAlias[0]).toMatchObject({ docId: roadmap, match: "alias", text: "Q-plan" })

    const byHeading = await switchAs(member, "forecast")
    expect(byHeading.map((hit) => [hit.docId, hit.match, hit.text])).toEqual([
      [planning, "heading", "Quarterly forecast"],
    ])
  })

  test("matches the letters of the query in order", async () => {
    const hits = await switchAs(member, "qrtrdmp")
    expect(hits.map((hit) => hit.docId)).toContain(roadmap)
  })

  test("an empty query answers nothing", async () => {
    expect(await switchAs(member, "   ")).toEqual([])
  })

  test("never returns a doc the caller cannot read, by title, alias or heading", async () => {
    const hits = [
      ...(await switchAs(member, "quarterly")),
      ...(await switchAs(member, "zebra memo")),
      ...(await switchAs(member, "forecast")),
    ]
    const ids = hits.map((hit) => hit.docId)
    expect(ids).not.toContain(secret)
    expect(ids).not.toContain(hiddenProjectDoc)
    expect(hits.map((hit) => hit.title)).not.toContain("Quarterly secrets")
    expect(await switchAs(member, "zebra memo")).toEqual([])
  })

  test("the people who may read them do find them", async () => {
    const ids = (await switchAs(owner, "quarterly")).map((hit) => hit.docId)
    expect(ids).toEqual(expect.arrayContaining([roadmap, secret, hiddenProjectDoc, planning]))
    const alias = await switchAs(owner, "zebra memo")
    expect(alias[0]).toMatchObject({ docId: secret, match: "alias" })
  })
})
