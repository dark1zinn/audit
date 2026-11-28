import { afterAll, beforeAll, expect, test } from "bun:test"
import { writeTrail } from "@audit/application/trail"
import { listTrail, verifyTrail } from "@audit/application/trail-queries"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let admin: Person
let member: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Admin", "admin")
  member = await addPerson(database, owner, "Member", "member")
}, 60_000)

afterAll(() => database.drop())

test("another person's subject-less rows stay out of the admin trail", async () => {
  // The row the command pipeline writes for a command that recorded nothing (read state, saves).
  await runAs(database, member.actor)(writeTrail({ action: "test.personal" }))
  await runAs(database, admin.actor)(writeTrail({ action: "test.own" }))

  const page = await runAs(database, admin.actor)(listTrail({ action: "test." }))
  expect(page.events.map((event) => event.action)).toEqual(["test.own"])
})

test("only the owner gets the trail-wide counts of a verification", async () => {
  const asAdmin = await runAs(database, admin.actor)(verifyTrail())
  expect(asAdmin).toMatchObject({ checked: null, pending: null, overdue: null, head: null })
  const asOwner = await runAs(database, owner.actor)(verifyTrail())
  expect(typeof asOwner.checked).toBe("number")
  expect(asOwner.ok).toBe(asAdmin.ok)
})
