import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { importDoc } from "@audit/application/docs/commands"
import { uploadFile } from "@audit/application/files/commands"
import * as people from "@audit/application/people/commands"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { EntityId } from "@audit/domain/ids"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit, Option } from "effect"

let database: TestDatabase
let owner: Person
let admin: Person
let member: Person
let doomed: Person

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) =>
          typeof error === "object" && error !== null && "_tag" in error
            ? String(error._tag)
            : "unknown",
        ),
        Option.getOrElse(() => "defect"),
      )
    : "success"

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  admin = await addPerson(database, owner, "Cy", "admin")
  member = await addPerson(database, owner, "Di", "member")
  doomed = await addPerson(database, owner, "Ed", "member")
})

afterAll(async () => {
  await database.drop()
})

describe("people.deleteMember", () => {
  test("only the owner can delete members", async () => {
    const exit = await exitAs(database, admin.actor)(people.deleteMember.execute(member.userId))
    expect(failureTag(exit)).toBe("Forbidden")
  })

  test("nobody deletes their own account or the owner", async () => {
    const self = await exitAs(database, owner.actor)(people.deleteMember.execute(owner.userId))
    expect(failureTag(self)).toBe("Forbidden")
    const ownerTarget = await exitAs(
      database,
      admin.actor,
    )(people.deleteMember.execute(owner.userId))
    expect(failureTag(ownerTarget)).toBe("Forbidden")
  })

  test("deleting a member removes access and anonymises the account", async () => {
    await runAs(database, owner.actor)(people.deleteMember.execute(doomed.userId))

    const [membership] = await database.superuser`
      select count(*)::int as n from workspace_members where user_id = ${doomed.userId}`
    expect(membership?.n).toBe(0)

    const [account] = await database.superuser`
      select name, email, two_factor_enabled from "user" where id = ${doomed.userId}`
    expect(account?.name).toBe("Deleted member")
    expect(account?.email).toBe(`deleted+${doomed.userId}@invalid`)
    expect(account?.two_factor_enabled).toBe(false)

    const [profile] = await database.superuser`
      select display_name, deactivated_at, deleted_at from user_profiles where user_id = ${doomed.userId}`
    expect(profile?.display_name).toBe("Deleted member")
    expect(profile?.deactivated_at).not.toBeNull()
    expect(profile?.deleted_at).not.toBeNull()

    const [trail] = await database.superuser`
      select count(*)::int as n from trail_events
      where action = 'member.deleted' and entity_id = ${doomed.userId}`
    expect(trail?.n).toBe(1)
  })

  test("a deleted member is no longer a member and cannot be deleted again", async () => {
    const exit = await exitAs(database, owner.actor)(people.deleteMember.execute(doomed.userId))
    expect(failureTag(exit)).toBe("NotFound")
  })

  test("deleting a member removes their AI data and clears them as uploader", async () => {
    const leaving = await addPerson(database, owner, "Gus", "member")
    const doc = await runAs(
      database,
      leaving.actor,
    )(importDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, markdown: "# Gus" }))
    const file = await runAs(
      database,
      leaving.actor,
    )(
      uploadFile.execute({
        parentId: doc.id as EntityId,
        name: "gus.txt",
        content: new Blob([new TextEncoder().encode("Gus was here")]),
      }),
    )
    const [conversation] = await database.superuser`
      insert into ai_conversations (user_id, title) values (${leaving.userId}, 'Private chat')
      returning id`
    await database.superuser`
      insert into ai_messages (conversation_id, role, parts)
      values (${conversation.id}, 'user', '[{"type":"text","text":"a secret"}]'::jsonb)`
    await database.superuser`
      insert into ai_proposals (user_id, conversation_id, command, expires_at)
      values (${leaving.userId}, ${conversation.id}, 'task.create', now() + interval '1 day')`
    await database.superuser`
      insert into ai_user_preferences (user_id, auto_approve_tools)
      values (${leaving.userId}, '{create_task}')`

    await runAs(database, owner.actor)(people.deleteMember.execute(leaving.userId))

    const [left] = await database.superuser`
      select
        (select count(*)::int from ai_conversations where user_id = ${leaving.userId}) as conversations,
        (select count(*)::int from ai_messages where conversation_id = ${conversation.id}) as messages,
        (select count(*)::int from ai_proposals where user_id = ${leaving.userId}) as proposals,
        (select count(*)::int from ai_user_preferences where user_id = ${leaving.userId}) as preferences,
        (select count(*)::int from files where uploaded_by = ${leaving.userId}) as uploads`
    expect(left).toEqual({
      conversations: 0,
      messages: 0,
      proposals: 0,
      preferences: 0,
      uploads: 0,
    })
    const [kept] = await database.superuser`select uploaded_by from files where id = ${file.id}`
    expect(kept).toEqual({ uploaded_by: null })
  })
})
