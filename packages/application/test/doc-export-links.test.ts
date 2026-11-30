import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, renameDoc, setDocRestricted } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { exportDoc } from "@audit/application/docs/queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person

const space = WORKSPACE_SPACE_ID as EntityId

const heading = (id: string, text: string): JsonNode => ({
  type: "heading",
  attrs: { level: 2, id },
  content: [{ type: "text", text }],
})
const link = (targetId: string | null, title: string, anchor: string | null = null): JsonNode => ({
  type: "wikilink",
  attrs: { targetType: "doc", targetId, title, anchor, alias: null },
})

const newDoc = (title: string) =>
  runAs(database, owner.actor)(createDoc.execute({ parentId: space, title })).then((doc) => doc.id)

const save = (docId: DocId, content: ReadonlyArray<JsonNode>) =>
  runAs(
    database,
    owner.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState({ type: "doc", content }) }))

const exportAs = (person: Person, docId: DocId, mode: "portable" | "lossless") =>
  runAs(database, person.actor)(exportDoc(docId, "md", mode)).then((exported) => exported.body)

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
}, 60_000)

afterAll(() => database.drop())

describe("portable export of links", () => {
  test("writes the current doc titles and heading texts; hidden targets keep the stored text", async () => {
    const roadmap = await newDoc("Roadmap")
    await save(roadmap, [heading("goals1", "Goals")])
    const secret = await newDoc("Board pack")
    const notes = await newDoc("Notes")
    await save(notes, [
      heading("intro1", "Intro"),
      {
        type: "paragraph",
        content: [
          link(roadmap, "Roadmap", "goals1"),
          { type: "text", text: " and " },
          link(null, "", "intro1"),
          { type: "text", text: " and " },
          link(secret, "Board pack"),
        ],
      },
    ])
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secret, restricted: true }))

    // Renamed after the links were written: the doc, its heading, the hidden doc and this doc's own heading.
    await runAs(database, owner.actor)(renameDoc.execute({ docId: roadmap, title: "Roadmap 2027" }))
    await save(roadmap, [heading("goals1", "Objectives")])
    await runAs(
      database,
      owner.actor,
    )(renameDoc.execute({ docId: secret, title: "Board pack: layoffs" }))
    await save(notes, [
      heading("intro1", "Introduction"),
      {
        type: "paragraph",
        content: [
          link(roadmap, "Roadmap", "goals1"),
          { type: "text", text: " and " },
          link(null, "", "intro1"),
          { type: "text", text: " and " },
          link(secret, "Board pack"),
        ],
      },
    ])

    const portable = await exportAs(member, notes, "portable")
    expect(portable).toContain("[[Roadmap 2027#Objectives]]")
    expect(portable).toContain("[[#Introduction]]")
    expect(portable).toContain("[[Board pack]]")
    expect(portable).not.toContain("layoffs")

    // The owner sees the hidden doc, so its export names it as it is now.
    expect(await exportAs(owner, notes, "portable")).toContain("[[Board pack: layoffs]]")
    // Lossless keeps the stored text, which a re-import reads back.
    expect(await exportAs(member, notes, "lossless")).toContain("[[Roadmap#goals1]]")
  })
})
