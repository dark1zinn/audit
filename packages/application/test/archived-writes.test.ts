import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createDoc,
  createDocVersion,
  deleteDoc,
  grantDocAccess,
  revokeDocAccess,
} from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { uploadFile } from "@audit/application/files/commands"
import { archiveProject, createProject } from "@audit/application/projects/commands"
import type { DocId, ProjectId } from "@audit/domain/ids"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Exit } from "effect"

let database: TestDatabase
let owner: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
}, 60_000)

afterAll(() => database.drop())

describe("archived projects reject content writes", () => {
  test("a doc in an archived project cannot be saved, nor a file uploaded into it", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "FROZEN", name: "Frozen" }))
    const projectId = project.id as ProjectId
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: projectId, title: "Notes" }))
    await runAs(database, owner.actor)(archiveProject.execute({ projectId }))

    const saved = await exitAs(
      database,
      owner.actor,
    )(
      saveDocContent.execute({
        docId: doc.id as DocId,
        ydocState: jsonToState({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Late edit" }] }],
        }),
      }),
    )
    expect(Exit.isFailure(saved)).toBe(true)

    const uploaded = await exitAs(
      database,
      owner.actor,
    )(
      uploadFile.execute({
        parentId: projectId,
        name: "late.pdf",
        content: new Blob([new TextEncoder().encode("%PDF-1.4\n")]),
      }),
    )
    expect(Exit.isFailure(uploaded)).toBe(true)
  })
})

describe("archived projects reject doc settings, versions and deletion", () => {
  test("granting, revoking, versioning and deleting a doc in an archived project are refused", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "ICED", name: "Iced" }))
    const projectId = project.id as ProjectId
    const doc = await runAs(
      database,
      owner.actor,
    )(createDoc.execute({ parentId: projectId, title: "Spec" }))
    const docId = doc.id as DocId
    await runAs(database, owner.actor)(archiveProject.execute({ projectId }))

    const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
      await exitAs(
        database,
        owner.actor,
      )(
        grantDocAccess.execute({
          docId,
          principalType: "role",
          principalId: "member",
          role: "editor",
        }),
      ),
      await exitAs(
        database,
        owner.actor,
      )(revokeDocAccess.execute({ docId, principalType: "role", principalId: "member" })),
      await exitAs(
        database,
        owner.actor,
      )(createDocVersion.execute({ docId, label: "Frozen copy" })),
      await exitAs(database, owner.actor)(deleteDoc.execute({ docId })),
    ]
    for (const exit of exits) {
      expect(Exit.isFailure(exit)).toBe(true)
      expect(JSON.stringify(Exit.isFailure(exit) ? exit.cause : null)).toContain(
        "This project is archived",
      )
    }

    const [row] = await database.superuser<
      Array<{ versions: number; grants: number; deleted: boolean }>
    >`select
        (select count(*)::int from doc_versions where doc_id = ${docId}) as versions,
        (select count(*)::int from access_entries where resource_id = ${docId}) as grants,
        (select deleted_at is not null from entities where id = ${docId}) as deleted`
    expect(row).toEqual({ versions: 0, grants: 0, deleted: false })
  })
})
