import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, moveDoc } from "@audit/application/docs/commands"
import { createDocComment, listDocComments } from "@audit/application/docs/comments"
import { getDoc } from "@audit/application/docs/queries"
import { uploadFile } from "@audit/application/files/commands"
import { openFile } from "@audit/application/files/queries"
import { createProject, deleteProject } from "@audit/application/projects/commands"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId, ProjectId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person

const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n%moved body\n")
const body = (text: string) => ({
  type: "doc" as const,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
})

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Member", "member")
}, 30_000)

afterAll(() => database.drop())

describe("moving a doc out of a project", () => {
  test("its comments, files and child docs leave the project with it", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "MOVA", name: "Leaving", visibility: "workspace" }))
    const projectId = project.id as ProjectId
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: projectId as EntityId, title: "Handbook" }))
    const docId = doc.id as DocId
    const child = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: docId as EntityId, title: "Chapter" }))
    const comment = await runAs(
      database,
      owner.actor,
    )(createDocComment.execute({ docId, body: body("Keep this note") }))
    const docFile = await runAs(
      database,
      owner.actor,
    )(
      uploadFile.execute({
        parentId: docId as EntityId,
        name: "doc.pdf",
        content: new Blob([PDF_BYTES]),
      }),
    )
    const commentFile = await runAs(
      database,
      owner.actor,
    )(
      uploadFile.execute({
        parentId: comment.id as EntityId,
        name: "comment.pdf",
        content: new Blob([PDF_BYTES]),
      }),
    )

    await runAs(
      database,
      owner.actor,
    )(moveDoc.execute({ docId, parentId: WORKSPACE_SPACE_ID as EntityId }))
    await runAs(database, owner.actor)(deleteProject.execute({ projectId, confirm: "MOVA" }))

    const comments = await runAs(database, member.actor)(listDocComments(docId))
    expect(comments.map((row) => row.id)).toEqual([comment.id])
    const chapter = await runAs(database, member.actor)(getDoc(child.id as DocId))
    expect(chapter.projectId).toBeNull()
    for (const file of [docFile, commentFile]) {
      const opened = await runAs(database, member.actor)(openFile(file.id, "original"))
      expect(opened.name).toBe(file.name)
    }
  })
})
