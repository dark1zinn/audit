import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, setDocRestricted } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { PREVIEW_BLOCKS, previewDoc } from "@audit/application/docs/queries"
import { resolveEntities } from "@audit/application/references"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let member: Person
let roadmap: DocId
let hidden: DocId

const space = WORKSPACE_SPACE_ID as EntityId
const missing = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" as DocId

const heading = (level: number, id: string, text: string): JsonNode => ({
  type: "heading",
  attrs: { level, id },
  content: [{ type: "text", text }],
})
const paragraph = (id: string, text: string): JsonNode => ({
  type: "paragraph",
  attrs: { id },
  content: [{ type: "text", text }],
})

const newDoc = async (title: string, content: ReadonlyArray<JsonNode>) => {
  const doc = await runAs(database, owner.actor)(createDoc.execute({ parentId: space, title }))
  await runAs(
    database,
    owner.actor,
  )(saveDocContent.execute({ docId: doc.id, ydocState: jsonToState({ type: "doc", content }) }))
  return doc.id
}

const textsOf = (content: unknown) =>
  ((content as JsonNode | null)?.content ?? []).map((node) =>
    (node.content ?? []).map((child) => child.text ?? "").join(""),
  )

/** The failure an exit carries, with the id it names left out. */
const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "success"
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  if (typeof error !== "object" || error === null) return error
  return Object.fromEntries(Object.entries(error).filter(([key]) => key !== "id"))
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  roadmap = await newDoc("Roadmap", [
    paragraph("intro1", "Intro"),
    heading(2, "goals1", "Goals"),
    paragraph("g1", "Ship the beta"),
    heading(3, "detail1", "Detail"),
    paragraph("d1", "Fine print"),
    heading(2, "risks1", "Risks"),
    paragraph("r1", "Scope creep"),
    ...Array.from({ length: 10 }, (_, index) => paragraph(`x${index}`, `Filler ${index}`)),
  ])
  hidden = await newDoc("Acquisition plan", [heading(2, "terms1", "Terms")])
  await runAs(database, owner.actor)(setDocRestricted.execute({ docId: hidden, restricted: true }))
}, 60_000)

afterAll(() => database.drop())

describe("doc previews", () => {
  test("a heading previews its section, up to the next heading of its level", async () => {
    const preview = await runAs(database, member.actor)(previewDoc(roadmap, "goals1"))
    expect(preview.title).toBe("Roadmap")
    expect(textsOf(preview.content)).toEqual(["Goals", "Ship the beta", "Detail", "Fine print"])
  })

  test("a block previews that block; no anchor the start of the doc, capped", async () => {
    const block = await runAs(database, member.actor)(previewDoc(roadmap, "^r1"))
    expect(textsOf(block.content)).toEqual(["Scope creep"])
    const start = await runAs(database, member.actor)(previewDoc(roadmap, null))
    expect(textsOf(start.content)).toHaveLength(PREVIEW_BLOCKS)
    expect(textsOf(start.content)[0]).toBe("Intro")
    const gone = await runAs(database, member.actor)(previewDoc(roadmap, "nope"))
    expect(gone.content).toBeNull()
  })

  test("a doc the viewer may not read answers like a missing one", async () => {
    const hiddenExit = await exitAs(database, member.actor)(previewDoc(hidden, "terms1"))
    const missingExit = await exitAs(database, member.actor)(previewDoc(missing, "terms1"))
    expect(failureOf(hiddenExit)).toEqual(failureOf(missingExit))
    expect(failureOf(hiddenExit)).not.toBe("success")
  })

  test("render-time titles of a hidden target say nothing more than a missing one", async () => {
    const refs = await runAs(database, member.actor)(resolveEntities([hidden, missing]))
    expect(refs[hidden]).toEqual({ id: hidden, restricted: true, deleted: false })
    expect(refs[missing]).toEqual({ id: missing, restricted: true, deleted: false })
    expect(JSON.stringify(refs)).not.toContain("Acquisition")
  })
})
