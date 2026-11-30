import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, grantDocAccess, setDocRestricted } from "@audit/application/docs/commands"
import { loadDocState, saveDocContent } from "@audit/application/docs/content"
import { resolveDocLink } from "@audit/application/docs/link-resolve"
import { LiveDocuments, type LiveEdit } from "@audit/application/docs/live-documents"
import { getDoc } from "@audit/application/docs/queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState, jsonToYdoc, ydocToJson } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Effect, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let member: Person

const space = WORKSPACE_SPACE_ID as EntityId

const newDoc = (person: Person, title: string, parentId: EntityId = space) =>
  runAs(database, person.actor)(createDoc.execute({ parentId, title })).then((doc) => doc.id)

const wikilink = (title: string, anchor: string | null = null): JsonNode => ({
  type: "wikilink",
  attrs: { targetType: "doc", targetId: null, anchor, alias: null, title },
})

const save = (person: Person, docId: DocId, content: ReadonlyArray<JsonNode>) =>
  runAs(
    database,
    person.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState({ type: "doc", content }) }))

const linking = (person: Person, docId: DocId, title: string, anchor: string | null = null) =>
  save(person, docId, [
    { type: "paragraph", content: [{ type: "text", text: "See " }, wikilink(title, anchor)] },
  ])

const linksIn = async (docId: DocId) => {
  const state = await runAs(database, owner.actor)(loadDocState(docId))
  const found: Array<Record<string, unknown>> = []
  const walk = (node: JsonNode) => {
    if (node.type === "wikilink") found.push({ ...node.attrs })
    node.content?.forEach(walk)
  }
  walk(state.content as JsonNode)
  return found
}

const unresolvedTitles = async (docId: DocId) =>
  (
    await database.superuser<Array<{ target_title: string | null }>>`
      select target_title from "references" where source_id = ${docId} and target_id is null`
  ).map((row) => row.target_title)

const resolvedTrail = async (docId: DocId) =>
  (
    await database.superuser<Array<{ n: number }>>`
      select count(*)::int as n from trail_events
      where entity_id = ${docId} and action = 'doc.links_resolved'`
  )[0]?.n

/** The error tag of a failed exit, or "success". */
const tag = (result: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(result)) return "success"
  const error = Option.getOrUndefined(Cause.findErrorOption(result.cause))
  return typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
}, 60_000)

afterAll(() => database.drop())

describe("doc.link.resolve", () => {
  test("creates the doc in the linking doc's folder and resolves the links to it", async () => {
    const folder = await newDoc(owner, "Team")
    const notes = await newDoc(owner, "Notes", folder)
    await linking(owner, notes, "Not yet written")

    const result = await runAs(
      database,
      owner.actor,
    )(resolveDocLink({ docId: notes, title: "Not yet written" }))

    expect(result.created).toBe(true)
    expect(result.title).toBe("Not yet written")
    const created = await runAs(database, owner.actor)(getDoc(result.docId))
    expect(created.parentId).toBe(folder)
    expect(await linksIn(notes)).toEqual([
      {
        targetType: "doc",
        targetId: result.docId,
        anchor: null,
        alias: null,
        title: "Not yet written",
      },
    ])
    expect(await unresolvedTitles(notes)).toEqual([])
    expect(await resolvedTrail(notes)).toBe(1)
  })

  test("resolves only the links the creator may edit, and says nothing about the others", async () => {
    // Mia's own doc, a doc hidden from her and a doc she may only read, all linking "Plan X".
    const mine = await newDoc(member, "Mia's notes")
    const hidden = await newDoc(owner, "Board minutes")
    await linking(owner, hidden, "Plan X")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: hidden, restricted: true }))
    const readOnly = await newDoc(owner, "Published")
    await linking(owner, readOnly, "plan x")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: readOnly, restricted: true }))
    await runAs(
      database,
      owner.actor,
    )(
      grantDocAccess.execute({
        docId: readOnly,
        principalType: "user",
        principalId: member.userId,
        role: "viewer",
      }),
    )
    await linking(member, mine, "Plan X")

    const result = await runAs(
      database,
      member.actor,
    )(resolveDocLink({ docId: mine, title: "Plan X" }))

    expect(Object.keys(result).toSorted()).toEqual(["created", "docId", "title"])
    expect((await linksIn(mine))[0]?.["targetId"]).toBe(result.docId)
    for (const untouched of [hidden, readOnly]) {
      expect((await linksIn(untouched))[0]?.["targetId"]).toBeNull()
      expect(await unresolvedTitles(untouched)).toHaveLength(1)
      expect(await resolvedTrail(untouched)).toBe(0)
    }
  })

  test("reuses the closest doc with that title the actor can see, heading text becoming its id", async () => {
    const roadmap = await newDoc(owner, "Roadmap")
    await save(owner, roadmap, [
      {
        type: "heading",
        attrs: { level: 2, id: "goals1" },
        content: [{ type: "text", text: "Goals" }],
      },
    ])
    // A nearer doc of the same title that Mia cannot see is not a candidate.
    const folder = await newDoc(member, "Mia's folder")
    const secret = await newDoc(owner, "Roadmap", folder)
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secret, restricted: true }))
    const notes = await newDoc(member, "Planning", folder)
    await linking(member, notes, "roadmap", "Goals")

    const result = await runAs(
      database,
      member.actor,
    )(resolveDocLink({ docId: notes, title: "roadmap" }))

    expect(result).toEqual({ docId: roadmap, title: "Roadmap", created: false })
    expect(await linksIn(notes)).toEqual([
      { targetType: "doc", targetId: roadmap, anchor: "goals1", alias: null, title: "Roadmap" },
    ])
  })

  test("docs open in the collaboration server take the change live, after the commit", async () => {
    const notes = await newDoc(owner, "Live notes")
    const target = await newDoc(owner, "Live target")
    const calls: Array<{ docId: DocId; edit: LiveEdit; committed: boolean }> = []
    const live = {
      isOpen: (docId: DocId) => docId === notes,
      updateLinks: (docId: DocId, edit: LiveEdit) =>
        Effect.promise(async () => {
          // The command has committed: the stored doc already links the target.
          const committed = (await linksIn(notes))[0]?.["targetId"] === target
          calls.push({ docId, edit, committed })
        }),
    }
    await linking(owner, notes, "Live target")

    await runAs(
      database,
      owner.actor,
    )(
      resolveDocLink({ docId: notes, title: "Live target" }).pipe(
        Effect.provideService(LiveDocuments, live),
      ),
    )

    expect(calls.map((call) => [call.docId, call.committed])).toEqual([[notes, true]])
    // A link typed in the live session and not saved yet resolves too.
    const session = jsonToYdoc({
      type: "doc",
      content: [{ type: "paragraph", content: [wikilink("LIVE TARGET")] }],
    })
    calls[0]?.edit(session)
    expect(ydocToJson(session).content?.[0]?.content?.[0]?.attrs).toMatchObject({
      targetId: target,
      title: "Live target",
    })
  })

  test("needs edit access to the linking doc; a hidden one answers like a missing one", async () => {
    const hidden = await newDoc(owner, "Hidden source")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: hidden, restricted: true }))
    const exit = await exitAs(database, member.actor)(resolveDocLink({ docId: hidden, title: "X" }))
    const missing = await exitAs(
      database,
      member.actor,
    )(resolveDocLink({ docId: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" as DocId, title: "X" }))
    expect(tag(exit)).toBe(tag(missing))
    expect(tag(exit)).not.toBe("success")
  })
})
