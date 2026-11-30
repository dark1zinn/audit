import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, importDoc, setDocRestricted } from "@audit/application/docs/commands"
import { loadDocState, saveDocContent } from "@audit/application/docs/content"
import { listAnchors } from "@audit/application/docs/queries"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { backlinks } from "@audit/application/references"
import { createTask } from "@audit/application/tasks/commands"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { BoardId, DocId, EntityId, ProjectId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit } from "effect"

let database: TestDatabase
let owner: Person
let member: Person

const spaceId = WORKSPACE_SPACE_ID as EntityId

const newDoc = (person: Person, title: string, parentId: EntityId = spaceId) =>
  runAs(
    database,
    person.actor,
  )(createDoc.execute({ parentId, title })).then((doc) => doc.id as DocId)

const save = (person: Person, docId: DocId, content: ReadonlyArray<JsonNode>) =>
  runAs(
    database,
    person.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState({ type: "doc", content }) }))

const paragraph = (...content: ReadonlyArray<JsonNode>): JsonNode => ({
  type: "paragraph",
  content,
})
const text = (value: string): JsonNode => ({ type: "text", text: value })
const heading = (id: string, value: string): JsonNode => ({
  type: "heading",
  attrs: { level: 2, id },
  content: [text(value)],
})
const wikilink = (attrs: {
  targetId: string | null
  title: string
  anchor?: string
  targetType?: string
}): JsonNode => ({
  type: "wikilink",
  attrs: { targetType: "doc", anchor: null, alias: null, ...attrs },
})

interface ReferenceRow {
  kind: string
  target_id: string | null
  target_anchor: string | null
  target_title: string | null
}

const referencesFrom = async (sourceId: string): Promise<ReferenceRow[]> => [
  ...(await database.superuser<ReferenceRow[]>`
    select kind, target_id, target_anchor, target_title from "references"
    where source_id = ${sourceId} order by kind, target_title nulls first, target_anchor nulls first`),
]

interface AnchorRow {
  anchor_id: string
  kind: string
  text: string
  position: number
}

const anchorsOf = async (docId: string): Promise<AnchorRow[]> => [
  ...(await database.superuser<AnchorRow[]>`
    select anchor_id, kind, text, position from doc_anchors where doc_id = ${docId} order by position`),
]

const storedLinks = async (docId: DocId) => {
  const state = await runAs(database, owner.actor)(loadDocState(docId))
  const found: Array<Record<string, unknown>> = []
  const walk = (node: JsonNode) => {
    if (node.type === "wikilink" || node.type === "embed" || node.type === "mention") {
      found.push({ type: node.type, ...node.attrs })
    }
    node.content?.forEach(walk)
  }
  walk(state.content as JsonNode)
  return found
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
})

afterAll(() => database.drop())

describe("doc links and anchors", () => {
  test("a save stores wikilinks (with anchors), unresolved links, embeds and the doc's anchors", async () => {
    const target = await newDoc(owner, "Roadmap")
    const source = await newDoc(owner, "Notes")
    await save(owner, source, [
      heading("h1", "Plan"),
      {
        type: "paragraph",
        attrs: { id: "p1" },
        content: [
          text("See "),
          wikilink({ targetId: target, title: "Roadmap", anchor: "goals" }),
          text(" and "),
          wikilink({ targetId: target, title: "Roadmap" }),
          text(" and "),
          wikilink({ targetId: null, title: "Not yet written" }),
        ],
      },
      {
        type: "embed",
        attrs: { targetType: "doc", targetId: target, anchor: "^b1", title: "Roadmap", id: "e1" },
      },
    ])

    expect(await referencesFrom(source)).toEqual([
      { kind: "embed", target_id: target, target_anchor: "^b1", target_title: null },
      { kind: "wikilink", target_id: target, target_anchor: null, target_title: null },
      { kind: "wikilink", target_id: target, target_anchor: "goals", target_title: null },
      { kind: "wikilink", target_id: null, target_anchor: null, target_title: "Not yet written" },
    ])
    expect(await anchorsOf(source)).toEqual([
      { anchor_id: "h1", kind: "heading", text: "Plan", position: 0 },
      {
        anchor_id: "p1",
        kind: "block",
        text: "See Roadmap and Roadmap and Not yet written",
        position: 1,
      },
      { anchor_id: "e1", kind: "block", text: "Roadmap", position: 2 },
    ])

    // The target lists the source once per kind, though it links three times.
    const groups = await runAs(database, owner.actor)(backlinks(target))
    const listed = groups.flatMap((group) =>
      group.items.map((item) => `${item.sourceId}:${item.kind}`),
    )
    expect(listed.toSorted()).toEqual([`${source}:embed`, `${source}:wikilink`])

    // Renaming the heading keeps its anchor; dropping the links drops their rows.
    await save(owner, source, [heading("h1", "Plan, revised"), paragraph(text("plain"))])
    expect(await referencesFrom(source)).toEqual([])
    expect((await anchorsOf(source)).map((row) => [row.anchor_id, row.text])).toEqual([
      ["h1", "Plan, revised"],
    ])
  })

  test("an imported link to an id the importer cannot see is stored unresolved, like a missing id", async () => {
    // Hidden from Mia: a restricted doc and a task in a restricted project.
    const secretDoc = await newDoc(owner, "Acquisition plan")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secretDoc, restricted: true }))
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "SECRET", name: "Secret", visibility: "restricted" }))
    const boardId = (await runAs(
      database,
      owner.actor,
    )(defaultBoardId(project.id as ProjectId))) as BoardId
    const secretTask = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Layoffs" }))
    const missing = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b"

    const markdown = [
      `Hidden [[Plan B]]<!--audit:doc:${secretDoc}--> and [[Plan C]]<!--audit:doc:${missing}-->.`,
      "",
      `Task [[ENG-1]]<!--audit:task:${secretTask.id}--> and [[ENG-2]]<!--audit:task:${missing}-->.`,
      "",
      `Person [@Someone](audit:user/${missing}).`,
      "",
    ].join("\n")
    const imported = await runAs(
      database,
      member.actor,
    )(importDoc.execute({ parentId: spaceId, title: "Carried ids", markdown }))
    const docId = imported.id as DocId

    expect(await storedLinks(docId)).toEqual([
      {
        type: "wikilink",
        targetType: "doc",
        targetId: null,
        anchor: null,
        alias: null,
        title: "Plan B",
      },
      {
        type: "wikilink",
        targetType: "doc",
        targetId: null,
        anchor: null,
        alias: null,
        title: "Plan C",
      },
      {
        type: "wikilink",
        targetType: "task",
        targetId: null,
        anchor: null,
        alias: null,
        title: "ENG-1",
      },
      {
        type: "wikilink",
        targetType: "task",
        targetId: null,
        anchor: null,
        alias: null,
        title: "ENG-2",
      },
    ])
    const state = await runAs(database, owner.actor)(loadDocState(docId))
    const stored = JSON.stringify(state.content)
    expect(stored).toContain("@Someone")
    expect(stored).not.toContain(secretDoc)
    expect(stored).not.toContain(secretTask.id)
    expect(stored).not.toContain("Acquisition plan")
    expect(stored).not.toContain("Layoffs")
    // Only title references, to nothing: the owner of the hidden doc sees no backlink from it.
    expect((await referencesFrom(docId)).every((row) => row.target_id === null)).toBe(true)
    const ownerView = await runAs(database, owner.actor)(backlinks(secretDoc))
    expect(ownerView.flatMap((group) => group.items.map((item) => item.sourceId))).not.toContain(
      docId,
    )
  })

  test("a save keeps links the doc already had, but unresolves new ids its editor cannot see", async () => {
    const secretDoc = await newDoc(owner, "Board minutes")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secretDoc, restricted: true }))
    const shared = await newDoc(owner, "Shared")
    const link = wikilink({ targetId: secretDoc, title: "Board minutes" })
    await save(owner, shared, [paragraph(text("by the owner "), link)])

    // Mia edits the doc: the owner's link stays, though Mia cannot see its target.
    await save(member, shared, [paragraph(text("edited by Mia "), link)])
    expect((await storedLinks(shared)).map((node) => node["targetId"])).toEqual([secretDoc])

    // A new link Mia pastes to the same hidden id in another doc is unresolved.
    const mine = await newDoc(member, "Mine")
    await save(member, mine, [
      paragraph(text("pasted "), wikilink({ targetId: secretDoc, title: "Guess" })),
    ])
    expect((await storedLinks(mine)).map((node) => [node["targetId"], node["title"]])).toEqual([
      [null, "Guess"],
    ])
    expect(await referencesFrom(mine)).toEqual([
      { kind: "wikilink", target_id: null, target_anchor: null, target_title: "Guess" },
    ])
  })

  test("import resolves links by title, nearest doc first, and heading text to the heading's id", async () => {
    const folder = await newDoc(owner, "Folder")
    const near = await newDoc(owner, "Glossary", folder)
    await newDoc(owner, "Glossary")
    await save(owner, near, [heading("terms1", "Terms"), paragraph(text("words"))])
    await newDoc(owner, "Twice")
    await newDoc(owner, "twice")

    const imported = await runAs(
      database,
      owner.actor,
    )(
      importDoc.execute({
        parentId: folder,
        title: "Imported links",
        markdown: "See [[glossary#Terms]], [[Twice]] and [[Nowhere]].\n",
      }),
    )
    expect(
      (await storedLinks(imported.id as DocId)).map((node) => [
        node["targetId"],
        node["title"],
        node["anchor"],
      ]),
    ).toEqual([
      [near, "Glossary", "terms1"],
      [null, "Twice", null],
      [null, "Nowhere", null],
    ])
  })

  test("same-note links import and save as links to the doc itself, with no reference row", async () => {
    const imported = await runAs(
      database,
      owner.actor,
    )(
      importDoc.execute({
        parentId: spaceId,
        title: "Same note",
        markdown: "## Goals ^g1\n\nSee [[#Goals]] and [[#^p1|that]].\n\nThis. ^p1\n",
      }),
    )
    const id = imported.id as DocId
    expect(
      (await storedLinks(id)).map((node) => [node["targetId"], node["title"], node["anchor"]]),
    ).toEqual([
      [id, "", "g1"],
      [id, "", "^p1"],
    ])
    expect(await referencesFrom(id)).toEqual([])

    const pasted = await newDoc(owner, "Pasted")
    await save(owner, pasted, [
      heading("h1", "Intro"),
      paragraph(text("Back to "), wikilink({ targetId: null, title: "", anchor: "Intro" })),
    ])
    expect((await storedLinks(pasted)).map((node) => [node["targetId"], node["anchor"]])).toEqual([
      [pasted, "h1"],
    ])
    expect(await referencesFrom(pasted)).toEqual([])
  })

  test("anchor autocomplete answers a doc the caller cannot read exactly like a missing doc", async () => {
    const secretDoc = await newDoc(owner, "Reorg")
    await save(owner, secretDoc, [heading("who1", "Who leaves")])
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secretDoc, restricted: true }))
    const shared = await newDoc(owner, "Open plan")
    await save(owner, shared, [heading("open1", "Open heading")])

    expect(await runAs(database, owner.actor)(listAnchors(secretDoc))).toEqual([
      { anchorId: "who1", kind: "heading", text: "Who leaves", position: 0 },
    ])
    expect(await runAs(database, member.actor)(listAnchors(shared))).toEqual([
      { anchorId: "open1", kind: "heading", text: "Open heading", position: 0 },
    ])
    const hidden = await exitAs(database, member.actor)(listAnchors(secretDoc))
    const missing = await exitAs(
      database,
      member.actor,
    )(listAnchors("6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" as DocId))
    const failure = (exit: typeof hidden) =>
      JSON.stringify(Exit.isFailure(exit) ? Cause.squash(exit.cause) : null)
        .replaceAll(secretDoc, "<id>")
        .replaceAll("6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", "<id>")
    expect(Exit.isFailure(hidden)).toBe(true)
    expect(failure(hidden)).toContain("NotFound")
    expect(failure(hidden)).toBe(failure(missing))
    expect(failure(hidden)).not.toContain("Who leaves")
  })
})
