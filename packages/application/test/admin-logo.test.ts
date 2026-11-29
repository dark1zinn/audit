import { afterAll, beforeAll, expect, test } from "bun:test"
import { updateBranding, uploadLogo } from "@audit/application/admin/commands"
import { createDoc } from "@audit/application/docs/commands"
import { uploadFile } from "@audit/application/files/commands"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { EntityId, FileId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

/** A 1×1 transparent PNG. */
const PNG = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
)

let database: TestDatabase
let owner: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
}, 60_000)

afterAll(() => database.drop())

const branding = (logoFileId: FileId) => ({
  name: "Acme",
  logoFileId,
  accentColor: "#336699",
  defaultTheme: "system" as const,
})

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined

const currentLogo = async () =>
  (await database.superuser`select logo_file_id from workspace`)[0]?.logo_file_id ?? null

test("the logo can only point at a file uploadLogo created", async () => {
  const doc = await runAs(
    database,
    owner.actor,
  )(createDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, title: "Private notes" }))
  const attachment = await runAs(
    database,
    owner.actor,
  )(uploadFile.execute({ parentId: doc.id as EntityId, name: "a.png", content: new Blob([PNG]) }))
  const before = await currentLogo()

  for (const id of [attachment.id as FileId, crypto.randomUUID() as FileId]) {
    const refused = await exitAs(database, owner.actor)(updateBranding.execute(branding(id)))
    expect(failure(refused)).toMatchObject({ _tag: "ValidationError", field: "logoFileId" })
  }
  expect(await currentLogo()).toBe(before)

  const logo = await runAs(
    database,
    owner.actor,
  )(uploadLogo.execute({ name: "logo.png", content: new Blob([PNG]) }))
  await runAs(database, owner.actor)(updateBranding.execute(branding(logo.id as FileId)))
  expect(await currentLogo()).toBe(logo.id)
})

test("a replaced logo is deleted, so the purge removes it", async () => {
  const first = await runAs(
    database,
    owner.actor,
  )(uploadLogo.execute({ name: "first.png", content: new Blob([PNG]) }))
  const second = await runAs(
    database,
    owner.actor,
  )(uploadLogo.execute({ name: "second.png", content: new Blob([PNG]) }))

  const rows =
    await database.superuser`select id, deleted_at from entities where id in ${database.superuser([first.id, second.id])}`
  const deleted = Object.fromEntries(
    rows.map((row: { id: string; deleted_at: Date | null }) => [row.id, row.deleted_at !== null]),
  )
  expect(deleted).toEqual({ [first.id]: true, [second.id]: false })
  expect(await currentLogo()).toBe(second.id)
})
