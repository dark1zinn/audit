import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createDoc,
  importDoc,
  setDocAliases,
  setDocProperties,
  setDocRestricted,
} from "@audit/application/docs/commands"
import { exportDoc, getDoc } from "@audit/application/docs/queries"
import { type DocProperties, WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person
let roadmap: DocId
let secret: DocId

const space = WORKSPACE_SPACE_ID as EntityId

const properties = (): DocProperties => ({
  tags: { type: "list", value: ["area/design", "draft"] },
  status: { type: "text", value: "in review" },
  "Release day": { type: "text", value: "2026-03-01" },
  wiki: { type: "text", value: "[[Not a link]]" },
  estimate: { type: "number", value: 3.5 },
  due: { type: "date", value: "2026-12-24" },
  approved: { type: "checkbox", value: true },
  owners: { type: "list", value: ["Ana", "42", "true"] },
  related: { type: "link", value: roadmap as EntityId },
})

const newDoc = (title: string) =>
  runAs(database, owner.actor)(createDoc.execute({ parentId: space, title })).then((doc) => doc.id)

const exportAs = (person: Person, docId: DocId, mode: "portable" | "lossless") =>
  runAs(database, person.actor)(exportDoc(docId, "md", mode)).then((exported) => exported.body)

const importAs = (person: Person, markdown: string, title = "Imported") =>
  runAs(database, person.actor)(importDoc.execute({ parentId: space, title, markdown }))

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  roadmap = await newDoc("Roadmap")
  secret = await newDoc("Board pack")
  await runAs(database, owner.actor)(setDocRestricted.execute({ docId: secret, restricted: true }))
}, 60_000)

afterAll(() => database.drop())

describe("front matter", () => {
  test("export writes aliases, tags and typed properties as Obsidian reads them", async () => {
    const docId = await newDoc("Spec")
    const asOwner = runAs(database, owner.actor)
    await asOwner(setDocProperties.execute({ docId, properties: properties() }))
    await asOwner(setDocAliases.execute({ docId, aliases: ["Specification", "PRD"] }))

    const portable = await exportAs(owner, docId, "portable")
    expect(portable.startsWith("---\n")).toBe(true)
    const front = portable.slice(0, portable.indexOf("\n---\n", 4) + 5)
    // Properties come in their stored order (Postgres `jsonb`: shorter names first).
    expect(front).toBe(
      [
        "---",
        "aliases:",
        "  - Specification",
        "  - PRD",
        "tags:",
        "  - area/design",
        "  - draft",
        "due: 2026-12-24",
        'wiki: "[[Not a link]]"',
        "owners:",
        "  - Ana",
        '  - "42"',
        '  - "true"',
        "status: in review",
        'related: "[[Roadmap]]"',
        "approved: true",
        "estimate: 3.5",
        "Release day: 2026-03-01",
        "---",
        "",
      ].join("\n"),
    )
  })

  test("a lossless export imports back to the same aliases and properties", async () => {
    const docId = await newDoc("Spec two")
    const asOwner = runAs(database, owner.actor)
    await asOwner(setDocProperties.execute({ docId, properties: properties() }))
    await asOwner(setDocAliases.execute({ docId, aliases: ["Second spec"] }))
    const lossless = await exportAs(owner, docId, "lossless")
    expect(lossless).toContain(`related: "[[Roadmap]]<!--audit:link:${roadmap}-->"`)

    const imported = await importAs(owner, lossless, "Spec two")
    expect(imported.issues).toEqual([])
    expect(imported.aliases).toEqual(["Second spec"])
    expect(imported.properties).toEqual(properties())
    // And again: the same bytes.
    expect(await exportAs(owner, imported.id, "lossless")).toBe(lossless)
  })

  test("a portable export imports back, link properties resolved by title", async () => {
    const docId = await newDoc("Spec three")
    await runAs(
      database,
      owner.actor,
    )(setDocProperties.execute({ docId, properties: { related: properties().related! } }))
    const imported = await importAs(owner, await exportAs(owner, docId, "portable"), "Spec three")
    expect(imported.properties).toEqual({ related: { type: "link", value: roadmap } })
  })

  test("values that cannot be carried over are reported, never dropped silently", async () => {
    const markdown = [
      "---",
      "aliases: [Other name, Imported, Other name, '   ']",
      "tags: [ok, 'bad tag!']",
      "empty:",
      '"bad:key": 1',
      `long: ${"x".repeat(2001)}`,
      "missing: '[[Nowhere at all]]'",
      `hidden: "[[Board pack]]<!--audit:link:${secret}-->"`,
      "kept: text",
      "---",
      "Body",
    ].join("\n")
    const imported = await importAs(member, markdown)
    expect(imported.aliases).toEqual(["Other name"])
    expect(imported.properties).toEqual({
      tags: { type: "list", value: ["ok"] },
      missing: { type: "text", value: "[[Nowhere at all]]" },
      hidden: { type: "text", value: "[[Board pack]]" },
      kept: { type: "text", value: "text" },
    })
    const issues = imported.issues.map((issue) => [issue.code, issue.subject])
    expect(issues).toEqual(
      expect.arrayContaining([
        ["invalid_tag", "bad tag!"],
        ["invalid_alias", "Other name"],
        ["invalid_alias", "   "],
        ["empty_property", "empty"],
        ["invalid_property", "bad:key"],
        ["invalid_property", "long"],
        ["unresolved_property_link", "missing"],
        ["unresolved_property_link", "hidden"],
      ]),
    )
    expect(issues).toHaveLength(8)
    // The hidden doc's id was not stored, and its title came only from the file itself.
    const stored = await runAs(database, member.actor)(getDoc(imported.id))
    expect(JSON.stringify(stored.properties)).not.toContain(secret)
  })
})
