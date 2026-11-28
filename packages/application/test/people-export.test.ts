import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { importDoc } from "@audit/application/docs/commands"
import { uploadFile } from "@audit/application/files/commands"
import * as people from "@audit/application/people/commands"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { EntityId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Fay", "member")
})

afterAll(async () => {
  await database.drop()
})

const trailCountFor = async (userId: string) => {
  const [row] = await database.superuser`
    select count(*)::int as n from trail_events
    where actor_type = 'user' and actor_id = ${userId}`
  return row?.n ?? 0
}

describe("people.exportMine", () => {
  test("exports the caller's own profile and only their own trail entries", async () => {
    const before = await trailCountFor(member.userId)
    const bundle = await runAs(database, member.actor)(people.exportMine.execute(undefined))

    expect(bundle.profile.userId).toBe(member.userId)
    expect(bundle.profile.email).toBe(member.email)
    expect(bundle.profile.role).toBe("member")
    expect(bundle.trail.length).toBe(before)
  })

  test("the export is recorded in the trail", async () => {
    await runAs(database, member.actor)(people.exportMine.execute(undefined))
    const [row] = await database.superuser`
      select count(*)::int as n from trail_events
      where action = 'me.exported' and actor_id = ${member.userId}`
    expect(row?.n).toBeGreaterThanOrEqual(1)
  })

  test("includes the caller's AI conversations, authored docs and uploaded files", async () => {
    const doc = await runAs(
      database,
      member.actor,
    )(
      importDoc.execute({
        parentId: WORKSPACE_SPACE_ID as EntityId,
        markdown: "# Fay's notes\n\nRemember the milk.",
        title: "Fay's notes",
      }),
    )
    const file = await runAs(
      database,
      member.actor,
    )(
      uploadFile.execute({
        parentId: doc.id as EntityId,
        name: "fay.txt",
        content: new Blob([new TextEncoder().encode("Fay's file")]),
      }),
    )
    const [conversation] = await database.superuser`
      insert into ai_conversations (user_id, title) values (${member.userId}, 'Planning')
      returning id`
    await database.superuser`
      insert into ai_messages (conversation_id, role, parts)
      values (${conversation.id}, 'user', '[{"type":"text","text":"plan my week"}]'::jsonb)`
    await database.superuser`
      insert into ai_conversations (user_id, title) values (${owner.userId}, 'Not Fay''s')`

    const bundle = await runAs(database, member.actor)(people.exportMine.execute(undefined))

    expect(bundle.aiConversations).toEqual([
      expect.objectContaining({
        id: conversation.id,
        title: "Planning",
        messages: [
          expect.objectContaining({
            role: "user",
            parts: [{ type: "text", text: "plan my week" }],
          }),
        ],
      }),
    ])
    expect(bundle.docs).toEqual([expect.objectContaining({ id: doc.id, title: "Fay's notes" })])
    expect(bundle.docs[0]?.contentText).toContain("Remember the milk.")
    expect(bundle.files).toEqual([
      expect.objectContaining({ id: file.id, name: "fay.txt", mime: file.mime, size: file.size }),
    ])
  })
})
