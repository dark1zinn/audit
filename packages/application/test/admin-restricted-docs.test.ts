import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, setDocRestricted } from "@audit/application/docs/commands"
import { createDocComment } from "@audit/application/docs/comments"
import { uploadFile } from "@audit/application/files/commands"
import { openFile } from "@audit/application/files/queries"
import { listTrail } from "@audit/application/trail-queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId, FileId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let admin: Person
let docId: DocId

const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n%fake body\n")
const paragraph = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Ada", "admin")
  const doc = await runAs(
    database,
    owner.actor,
  )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title: "Board minutes" }))
  docId = doc.id as DocId
  await runAs(database, owner.actor)(setDocRestricted.execute({ docId, restricted: true }))
}, 30_000)

afterAll(() => database.drop())

describe("admins on a restricted space doc", () => {
  test("reach its comments", async () => {
    const comment = await runAs(
      database,
      owner.actor,
    )(createDocComment.execute({ docId, body: paragraph("Approved") }))

    const page = await runAs(database, admin.actor)(listTrail({ entityId: comment.id as EntityId }))
    expect(page.events.map((event) => event.action)).toEqual(["doc.comment.create"])
  })

  test("download files attached to it and to its comments", async () => {
    const comment = await runAs(
      database,
      owner.actor,
    )(createDocComment.execute({ docId, body: paragraph("See attached") }))
    for (const parentId of [docId as EntityId, comment.id as EntityId]) {
      const file = await runAs(
        database,
        owner.actor,
      )(uploadFile.execute({ parentId, name: "minutes.pdf", content: new Blob([PDF_BYTES]) }))
      const opened = await runAs(database, admin.actor)(openFile(file.id as FileId, "original"))
      expect(opened.name).toBe("minutes.pdf")
    }
  })
})
