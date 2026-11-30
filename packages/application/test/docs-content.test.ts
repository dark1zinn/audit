import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createDoc,
  createDocVersion,
  deleteDoc,
  importDoc,
  restoreDocVersion,
  setDocRestricted,
} from "@audit/application/docs/commands"
import { docFreshness } from "@audit/application/docs/freshness"
import { exportDoc, loadDocState, saveDocContent } from "@audit/application/docs/content"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, DocVersionId, EntityId } from "@audit/domain/ids"
import { jsonToState, jsonToYdoc, ydocToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Exit } from "effect"

let database: TestDatabase
let owner: Person
let member: Person

const spaceId = WORKSPACE_SPACE_ID as EntityId

const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

const save = (docId: DocId, text: string) =>
  runAs(
    database,
    owner.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState(paragraph(text)) }))

const createOwnedDoc = (title: string) =>
  runAs(
    database,
    owner.actor,
  )(createDoc.execute({ parentId: spaceId, title })).then((doc) => doc.id as DocId)

const count = async (sql: Promise<Array<{ n: number }>>) => (await sql)[0]?.n ?? 0

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
})

afterAll(() => database.drop())

describe("doc content", () => {
  test("owner can create a space doc right after setup", async () => {
    const docId = await createOwnedDoc("Owner doc")
    expect(docId).toBeString()
  })

  test("saving content stores JSON and searchable text", async () => {
    const docId = await createOwnedDoc("Saved")
    await save(docId, "hello searchable world")
    const state = await runAs(database, owner.actor)(loadDocState(docId))
    expect(JSON.stringify(state.content)).toContain("hello searchable world")
    const [row] = await database.superuser<
      Array<{ content_text: string }>
    >`select content_text from docs where id = ${docId}`
    expect(row?.content_text).toContain("hello searchable world")
  })

  test("a state with data outside the document, or too large, is refused and not stored", async () => {
    const docId = await createOwnedDoc("Guarded")
    await save(docId, "kept text")
    const storedState = async () => {
      const [row] = await database.superuser<
        Array<{ ydoc: Uint8Array }>
      >`select ydoc from docs where id = ${docId}`
      return row?.ydoc
    }
    const before = await storedState()

    const junk = jsonToYdoc(paragraph("kept text"))
    junk.getMap("junk").set("blob", "x".repeat(1024))
    const oversized = jsonToYdoc(paragraph("y".repeat(9 * 1024 * 1024)))
    for (const document of [junk, oversized]) {
      const exit = await exitAs(
        database,
        owner.actor,
      )(saveDocContent.execute({ docId, ydocState: ydocToState(document) }))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.stringify(Exit.isFailure(exit) ? exit.cause : null)).toContain("ValidationError")
    }
    expect(await storedState()).toEqual(before)
  })

  test("every content save records doc.edited for the doc with a content hash", async () => {
    const docId = await createOwnedDoc("Audited")
    const [start] = await database.superuser<
      Array<{ seq: string }>
    >`select coalesce(max(seq), 0)::text as seq from trail_events`
    for (const text of ["one", "one two", "one two three", "one two three four"]) {
      await save(docId, text)
    }
    const rows = await database.superuser<
      Array<{ action: string; entity_id: string | null; meta: { details?: { sha256?: string } } }>
    >`select action, entity_id, meta from trail_events where seq > ${start!.seq}::bigint order by seq`
    expect(rows.map((row) => [row.action, row.entity_id])).toEqual(
      Array.from({ length: 4 }, () => ["doc.edited", docId]),
    )
    const hashes = rows.map((row) => row.meta.details?.sha256)
    expect(hashes.every((hash) => /^[0-9a-f]{64}$/.test(hash ?? ""))).toBe(true)
    expect(new Set(hashes).size).toBe(4)
  })

  test("restoring a version replaces content and records doc.version_restored", async () => {
    const docId = await createOwnedDoc("Versioned")
    await save(docId, "first draft")
    const version = await runAs(
      database,
      owner.actor,
    )(createDocVersion.execute({ docId, label: "v1" }))
    await save(docId, "second draft")

    await runAs(
      database,
      owner.actor,
    )(restoreDocVersion.execute({ docId, versionId: version.id as DocVersionId }))

    const state = await runAs(database, owner.actor)(loadDocState(docId))
    expect(JSON.stringify(state.content)).toContain("first draft")
    expect(JSON.stringify(state.content)).not.toContain("second draft")
    const restored = await count(
      database.superuser`select count(*)::int as n from trail_events
        where action = 'doc.version_restored' and entity_id = ${docId}`,
    )
    expect(restored).toBe(1)
  })

  test("restoring a version makes the doc's mentions match the restored content", async () => {
    const target = await createOwnedDoc("Mentioned")
    const hidden = await createOwnedDoc("Mentioned in private")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: hidden, restricted: true }))
    const docId = await createOwnedDoc("Mentioning")
    await save(docId, "no mentions yet")
    const plain = await runAs(
      database,
      owner.actor,
    )(createDocVersion.execute({ docId, label: "plain" }))
    const mention = (id: DocId) => ({ type: "mention", attrs: { id, type: "doc", label: "Doc" } })
    await runAs(
      database,
      owner.actor,
    )(
      saveDocContent.execute({
        docId,
        ydocState: jsonToState({
          type: "doc",
          content: [{ type: "paragraph", content: [mention(target), mention(hidden)] }],
        }),
      }),
    )
    const mentioned = await runAs(
      database,
      owner.actor,
    )(createDocVersion.execute({ docId, label: "mentions" }))
    const targets = async () =>
      (
        await database.superuser<Array<{ target_id: string }>>`
          select target_id from "references" where source_id = ${docId} and kind = 'mention'
          order by target_id`
      ).map((row) => row.target_id)
    expect(await targets()).toEqual([target, hidden].toSorted())

    // Mia cannot see the restricted doc; restoring still drops its mention.
    await runAs(
      database,
      member.actor,
    )(restoreDocVersion.execute({ docId, versionId: plain.id as DocVersionId }))
    expect(await targets()).toEqual([])

    await runAs(
      database,
      owner.actor,
    )(restoreDocVersion.execute({ docId, versionId: mentioned.id as DocVersionId }))
    expect(await targets()).toEqual([target, hidden].toSorted())
  })

  test("markdown import then export keeps the heading and emphasised text", async () => {
    const doc = await runAs(
      database,
      owner.actor,
    )(
      importDoc.execute({
        parentId: spaceId,
        title: "Imported",
        markdown: "# Heading\n\nHello **world**",
      }),
    )
    const exported = await runAs(database, owner.actor)(exportDoc(doc.id as DocId, "md"))
    expect(exported.body).toContain("Heading")
    expect(exported.body).toContain("**world**")
  })

  test("portable export shows live titles and heading text, but only for targets the exporter sees", async () => {
    const roadmap = await createOwnedDoc("Roadmap")
    await runAs(
      database,
      owner.actor,
    )(
      saveDocContent.execute({
        docId: roadmap,
        ydocState: jsonToState({
          type: "doc",
          content: [
            {
              type: "heading",
              attrs: { level: 2, id: "g1" },
              content: [{ type: "text", text: "Goals" }],
            },
          ],
        }),
      }),
    )
    const secret = await createOwnedDoc("Secret reorg")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: secret, restricted: true }))
    const link = (targetId: string, title: string, anchor: string | null) => ({
      type: "wikilink",
      attrs: { targetType: "doc", targetId, anchor, title, alias: null },
    })
    const docId = await createOwnedDoc("Linking")
    await runAs(
      database,
      owner.actor,
    )(
      saveDocContent.execute({
        docId,
        ydocState: jsonToState({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                link(roadmap, "Old roadmap", "g1"),
                { type: "text", text: " " },
                link(secret, "Stale title", null),
              ],
            },
          ],
        }),
      }),
    )
    const byOwner = await runAs(database, owner.actor)(exportDoc(docId, "md"))
    expect(byOwner.body).toBe("[[Roadmap#Goals]] [[Secret reorg]]\n")
    // The member cannot see the restricted doc: its stored title stays, nothing new is revealed.
    const byMember = await runAs(database, member.actor)(exportDoc(docId, "md"))
    expect(byMember.body).toBe("[[Roadmap#Goals]] [[Stale title]]\n")
  })

  test("lossless export round-trips ids that portable export leaves out", async () => {
    // A target the importer can see: carried ids of hidden or missing docs are not kept.
    const target = await createOwnedDoc("Roadmap")
    const markdown = [
      "# Plan ^h1",
      "",
      `See [[Roadmap#^b1|the roadmap]]<!--audit:doc:${target}#%5Eb1--> and ==this== #area/sub.`,
      "",
    ].join("\n")
    const doc = await runAs(
      database,
      owner.actor,
    )(importDoc.execute({ parentId: spaceId, title: "Ids", markdown }))
    const lossless = await runAs(
      database,
      owner.actor,
    )(exportDoc(doc.id as DocId, "md", "lossless"))
    expect(lossless.body).toBe(markdown)
    const portable = await runAs(database, owner.actor)(exportDoc(doc.id as DocId, "md"))
    expect(portable.body).toBe(
      "# Plan\n\nSee [[Roadmap#^b1|the roadmap]] and ==this== #area/sub.\n",
    )
  })

  test("an imported doc takes a title within the limit from its heading and is owned by its importer", async () => {
    const doc = await runAs(
      database,
      member.actor,
    )(importDoc.execute({ parentId: spaceId, markdown: `# ${"Long ".repeat(1000)}\n\nBody` }))
    expect(doc.title.length).toBeLessThanOrEqual(300)
    expect(doc.title.startsWith("Long Long")).toBe(true)
    expect(doc.title).toBe(doc.title.trim())
    expect(doc.ownerUserId).toBe(member.userId)
  })

  test("markdown longer than a stored doc may be is refused before it is parsed", async () => {
    const exit = await exitAs(
      database,
      owner.actor,
    )(importDoc.execute({ parentId: spaceId, markdown: "[".repeat(1024 * 1024 + 1) }))
    expect(Exit.isFailure(exit)).toBe(true)
    const cause = JSON.stringify(Exit.isFailure(exit) ? exit.cause : null)
    expect(cause).toContain("ValidationError")
    expect(cause).toContain("document is too large")
  })
})

describe("doc freshness", () => {
  test("a due doc notifies its owner once per review interval", async () => {
    const docId = await createOwnedDoc("Review me")
    await database.superuser`update docs set review_every_days = 1, owner_user_id = ${owner.userId},
      verified_at = now() - interval '3 days', review_notified_at = null where id = ${docId}`
    const notifications = () =>
      count(
        database.superuser`select count(*)::int as n from notifications
          where kind = 'doc_review_due' and entity_id = ${docId}`,
      )

    await runAs(database, owner.actor)(docFreshness.execute({}))
    expect(await notifications()).toBe(1)

    await runAs(database, owner.actor)(docFreshness.execute({}))
    expect(await notifications()).toBe(1)

    await database.superuser`update docs set review_notified_at = now() - interval '2 days'
      where id = ${docId}`
    await runAs(database, owner.actor)(docFreshness.execute({}))
    expect(await notifications()).toBe(2)
  })
})

describe("deleting workspace docs", () => {
  test("members delete docs they created but not other people's; owners delete any", async () => {
    const mine = await runAs(
      database,
      member.actor,
    )(createDoc.execute({ parentId: spaceId, title: "Mia's notes" }))
    const ownersDoc = await createOwnedDoc("Handbook")

    const denied = await exitAs(database, member.actor)(deleteDoc.execute({ docId: ownersDoc }))
    expect(Exit.isFailure(denied)).toBe(true)

    await runAs(database, member.actor)(deleteDoc.execute({ docId: mine.id as DocId }))
    await runAs(database, owner.actor)(deleteDoc.execute({ docId: ownersDoc }))
    const deleted = await database.superuser<Array<{ n: number }>>`
      select count(*)::int as n from entities
      where id in (${mine.id}, ${ownersDoc}) and deleted_at is not null`
    expect(deleted[0]?.n).toBe(2)
  })

  test("a deleted doc's state is not loaded", async () => {
    const docId = await createOwnedDoc("Gone")
    await save(docId, "deleted words")
    await runAs(database, owner.actor)(deleteDoc.execute({ docId }))
    const loaded = await exitAs(database, owner.actor)(loadDocState(docId))
    expect(Exit.isFailure(loaded) && JSON.stringify(loaded.cause)).toContain("NotFound")
  })

  test("hidden subpages survive a delete, moved up to the nearest surviving ancestor", async () => {
    const createAs = (person: Person, parentId: EntityId, title: string) =>
      runAs(
        database,
        person.actor,
      )(createDoc.execute({ parentId, title })).then((doc) => doc.id as DocId)
    const placement = async (docId: DocId) =>
      (
        await database.superuser<
          Array<{ live: boolean; parent_id: string; parent_doc_id: string | null }>
        >`
          select e.deleted_at is null as live, e.parent_id, d.parent_doc_id
          from entities e join docs d on d.id = e.id where e.id = ${docId}`
      )[0]

    const top = await createAs(member, spaceId, "Mia's plan")
    const middle = await createAs(member, top, "Mia's notes")
    const hidden = await createAs(owner, middle, "Salaries")
    await runAs(
      database,
      owner.actor,
    )(setDocRestricted.execute({ docId: hidden, restricted: true }))
    const hiddenChild = await createAs(owner, hidden, "Salary bands")

    await runAs(database, member.actor)(deleteDoc.execute({ docId: top }))

    expect((await placement(top))?.live).toBe(false)
    expect((await placement(middle))?.live).toBe(false)
    expect(await placement(hidden)).toEqual({ live: true, parent_id: spaceId, parent_doc_id: null })
    expect(await placement(hiddenChild)).toEqual({
      live: true,
      parent_id: hidden,
      parent_doc_id: hidden,
    })
    const [moved] = await database.superuser<Array<{ to: string }>>`
      select meta->'details'->>'to' as to from trail_events
      where action = 'doc.move' and entity_id = ${hidden}`
    expect(moved?.to).toBe(spaceId)
    const [deleted] = await database.superuser<Array<{ removed: number }>>`
      select (meta->'details'->>'removed')::int as removed from trail_events
      where action = 'doc.delete' and entity_id = ${top}`
    expect(deleted?.removed).toBe(2)
  })

  test("a doc with a visible subpage the actor cannot delete is refused", async () => {
    const parent = (
      await runAs(
        database,
        member.actor,
      )(createDoc.execute({ parentId: spaceId, title: "Mia's draft" }))
    ).id as DocId
    await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: parent, title: "Owner's section" }))

    const exit = await exitAs(database, member.actor)(deleteDoc.execute({ docId: parent }))
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("Forbidden")
    const [row] = await database.superuser<Array<{ live: boolean }>>`
      select deleted_at is null as live from entities where id = ${parent}`
    expect(row?.live).toBe(true)
  })

  test("the delete trail counts only the docs the delete removed", async () => {
    const parent = (
      await runAs(
        database,
        member.actor,
      )(createDoc.execute({ parentId: spaceId, title: "Mia's wiki" }))
    ).id as DocId
    await runAs(
      database,
      member.actor,
    )(createDoc.execute({ parentId: parent, title: "Mia's page" }))
    const gone = (
      await runAs(database, owner.actor)(createDoc.execute({ parentId: parent, title: "Secret" }))
    ).id as DocId
    await runAs(database, owner.actor)(setDocRestricted.execute({ docId: gone, restricted: true }))
    await runAs(database, owner.actor)(deleteDoc.execute({ docId: gone }))

    await runAs(database, member.actor)(deleteDoc.execute({ docId: parent }))
    const [row] = await database.superuser<Array<{ removed: number }>>`
      select (meta->'details'->>'removed')::int as removed from trail_events
      where action = 'doc.delete' and entity_id = ${parent}`
    expect(row?.removed).toBe(2)
  })
})
