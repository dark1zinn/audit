import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createDoc,
  importDoc,
  setDocAliases,
  setDocRestricted,
} from "@audit/application/docs/commands"
import { loadDocState } from "@audit/application/docs/content"
import { resolveDocLink } from "@audit/application/docs/link-resolve"
import { getDoc } from "@audit/application/docs/queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let member: Person

const space = WORKSPACE_SPACE_ID as EntityId

const newDoc = (person: Person, title: string) =>
  runAs(database, person.actor)(createDoc.execute({ parentId: space, title })).then((doc) => doc.id)

const errorOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined

const firstLink = async (docId: DocId) => {
  const state = await runAs(database, owner.actor)(loadDocState(docId))
  let found: Record<string, unknown> | undefined
  const walk = (node: JsonNode) => {
    if (node.type === "wikilink" && found === undefined) found = { ...node.attrs }
    node.content?.forEach(walk)
  }
  walk(state.content as JsonNode)
  return found
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
}, 60_000)

afterAll(() => database.drop())

describe("doc aliases", () => {
  test("are stored, listed on the doc and recorded as a diff", async () => {
    const docId = await newDoc(owner, "Quarterly planning")
    const node = await runAs(
      database,
      owner.actor,
    )(setDocAliases.execute({ docId, aliases: ["Q3 plan", "Planning"] }))
    expect(node.aliases).toEqual(["Q3 plan", "Planning"])
    expect((await runAs(database, owner.actor)(getDoc(docId))).aliases).toEqual([
      "Q3 plan",
      "Planning",
    ])
    const [row] = await database.superuser<Array<{ diff: unknown }>>`
      select diff from trail_events where entity_id = ${docId} and action = 'doc.aliases'`
    expect(JSON.stringify(row?.diff)).toContain("Q3 plan")
  })

  test("refuse repeats ignoring case, the title, blanks and more than 20", async () => {
    const docId = await newDoc(owner, "Runbook")
    for (const aliases of [
      ["Ops", "OPS"],
      ["runbook"],
      [""],
      [" padded "],
      Array.from({ length: 21 }, (_, index) => `alias ${index}`),
    ]) {
      const exit = await exitAs(database, owner.actor)(setDocAliases.execute({ docId, aliases }))
      expect(errorOf(exit)).toMatchObject({ _tag: "ValidationError" })
    }
    expect((await runAs(database, owner.actor)(getDoc(docId))).aliases).toEqual([])
  })

  test("need edit access", async () => {
    const docId = await newDoc(owner, "Locked")
    await runAs(database, owner.actor)(setDocRestricted.execute({ docId, restricted: true }))
    const exit = await exitAs(
      database,
      member.actor,
    )(setDocAliases.execute({ docId, aliases: ["x"] }))
    expect(Exit.isFailure(exit)).toBe(true)
  })

  test("resolve imported and create-on-click links, which then carry the real title", async () => {
    const target = await newDoc(owner, "Incident handbook")
    await runAs(
      database,
      owner.actor,
    )(setDocAliases.execute({ docId: target, aliases: ["On-call guide"] }))

    const imported = await runAs(
      database,
      member.actor,
    )(
      importDoc.execute({
        parentId: space,
        title: "Rotation",
        markdown: "Read the [[on-call guide]] first.\n",
      }),
    )
    expect(await firstLink(imported.id)).toMatchObject({
      targetId: target,
      title: "Incident handbook",
    })

    const notes = await runAs(
      database,
      member.actor,
    )(
      importDoc.execute({
        parentId: space,
        title: "Draft",
        markdown: "See [[On-call guide 2]].\n",
      }),
    )
    await runAs(
      database,
      owner.actor,
    )(setDocAliases.execute({ docId: target, aliases: ["On-call guide", "On-call guide 2"] }))
    const result = await runAs(
      database,
      member.actor,
    )(resolveDocLink({ docId: notes.id, title: "On-call guide 2" }))
    expect(result).toEqual({ docId: target, title: "Incident handbook", created: false })
    expect(await firstLink(notes.id)).toMatchObject({
      targetId: target,
      title: "Incident handbook",
    })
  })

  test("of a doc the importer cannot see resolve nothing", async () => {
    const hidden = await newDoc(owner, "Board pack")
    await runAs(
      database,
      owner.actor,
    )(setDocAliases.execute({ docId: hidden, aliases: ["Secret pack"] }))
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: hidden, restricted: true }))
    const imported = await runAs(
      database,
      member.actor,
    )(importDoc.execute({ parentId: space, title: "Guess", markdown: "[[Secret pack]]\n" }))
    expect(await firstLink(imported.id)).toMatchObject({ targetId: null, title: "Secret pack" })
  })
})
