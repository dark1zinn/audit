import { afterAll, beforeAll, expect, test } from "bun:test"
import { createProvider } from "@audit/application/ai/commands"
import { createConversation, deleteConversation } from "@audit/application/ai/conversations"
import {
  approveProposal,
  listProposals,
  proposeChange,
  rejectProposal,
} from "@audit/application/ai/proposals"
import { docEditRequest } from "@audit/application/ai/tool-commands"
import { importDoc, setDocRestricted } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { aiSettings, docs, trailEvents } from "@audit/db/schema"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { AiConversationId, DocId, EntityId } from "@audit/domain/ids"
import { markdownToJson } from "@audit/editor/markdown"
import { jsonToState, stateToJson } from "@audit/editor/ydoc"
import { Db } from "@audit/infrastructure/database"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { eq } from "drizzle-orm"
import { Effect, Schema } from "effect"

const PreviewWithDiff = Schema.Struct({
  diff: Schema.Struct({ before: Schema.String, after: Schema.String }),
})

const FEATURES = {
  assistant: true,
  semantic_search: true,
  summaries: true,
  doc_upkeep: true,
  editor: true,
  chat: true,
  board: true,
  calendar: true,
}

let database: TestDatabase
let owner: Person
let docId: DocId
let conversationId: AiConversationId

const OLD = "# Plan\n\nOld text here."
const NEW = "# Plan\n\nNew text replaces it."

const readRow = () =>
  runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const [row] = yield* db.select().from(docs).where(eq(docs.id, docId)).pipe(Effect.orDie)
      return row
    }),
  )

const readAiEdits = () =>
  runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db
        .select()
        .from(trailEvents)
        .where(eq(trailEvents.action, "doc.ai_edit_applied"))
        .pipe(Effect.orDie)
    }),
  )

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  const provider = await runAs(
    database,
    owner.actor,
  )(
    createProvider.execute({
      kind: "openai_compatible",
      name: "Doc edit",
      baseUrl: "https://93.184.216.34/v1",
      apiKey: "sk-test-DOCEDIT-1111",
      chatModel: "chat-test",
    }),
  )
  await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      yield* db
        .insert(aiSettings)
        .values({
          id: 1,
          enabled: true,
          allowedRoles: ["owner", "admin", "member", "guest"],
          features: FEATURES,
          defaultProviderId: provider.id as never,
        })
        .onConflictDoNothing()
        .pipe(Effect.orDie)
    }),
  )
  const doc = await runAs(
    database,
    owner.actor,
  )(importDoc.execute({ parentId: WORKSPACE_SPACE_ID as EntityId, markdown: OLD, title: "Plan" }))
  docId = doc.id as DocId
  const conversation = await runAs(
    database,
    owner.actor,
  )(createConversation.execute({ title: "Edit" }))
  conversationId = conversation.id
}, 60_000)

afterAll(() => database.drop())

test("a proposed doc edit changes nothing until approved, then applies through the restore path", async () => {
  const draft = await runAs(database, owner.actor)(docEditRequest({ docId, markdown: NEW }))
  const outcome = await runAs(
    database,
    owner.actor,
  )(
    proposeChange.execute({
      ...draft,
      tool: "propose_doc_edit",
      autoApprovable: false,
      conversationId,
    }),
  )
  expect(outcome.status).toBe("pending")

  const before = await readRow()
  expect(before?.contentText).toContain("Old text here.")

  const proposals = await runAs(database, owner.actor)(listProposals(conversationId))
  const listed = proposals.find((proposal) => proposal.id === outcome.proposalId)
  expect(listed).toBeDefined()
  const { diff } = Schema.decodeUnknownSync(PreviewWithDiff)(listed?.preview)
  expect(diff.before).toContain("Old text here.")
  expect(diff.after).toContain("New text replaces it.")

  await runAs(database, owner.actor)(approveProposal.execute({ proposalId: outcome.proposalId }))

  const after = await readRow()
  expect(after?.contentText).toContain("New text replaces it.")
  expect(after?.contentText).not.toContain("Old text here.")
  expect(stateToJson(after?.ydoc ?? null)).toEqual(markdownToJson(NEW))

  const trail = await readAiEdits()
  expect(trail).toHaveLength(1)
  expect(trail[0]?.entityId).toBe(docId)
})

test("approving a doc edit after the doc changed answers Conflict and keeps the newer text", async () => {
  const draft = await runAs(
    database,
    owner.actor,
  )(docEditRequest({ docId, markdown: "# Plan\n\nThe AI rewrite." }))
  const outcome = await runAs(
    database,
    owner.actor,
  )(
    proposeChange.execute({
      ...draft,
      tool: "propose_doc_edit",
      autoApprovable: false,
      conversationId,
    }),
  )
  await runAs(
    database,
    owner.actor,
  )(
    saveDocContent.execute({
      docId,
      ydocState: jsonToState(markdownToJson("# Plan\n\nTyped while the proposal waited.")),
    }),
  )

  const error = await runAs(
    database,
    owner.actor,
  )(approveProposal.execute({ proposalId: outcome.proposalId }).pipe(Effect.flip))
  expect(error._tag).toBe("Conflict")

  const after = await readRow()
  expect(after?.contentText).toContain("Typed while the proposal waited.")
  expect(after?.contentText).not.toContain("The AI rewrite.")
  const proposals = await runAs(database, owner.actor)(listProposals(conversationId))
  expect(proposals.find((proposal) => proposal.id === outcome.proposalId)?.status).toBe("pending")
})

test("deleting a conversation deletes its proposals and the doc text they hold", async () => {
  const conversation = await runAs(
    database,
    owner.actor,
  )(createConversation.execute({ title: "Short-lived" }))
  const draft = await runAs(
    database,
    owner.actor,
  )(docEditRequest({ docId, markdown: "# Plan\n\nDraft that should not outlive its chat." }))
  const outcome = await runAs(
    database,
    owner.actor,
  )(
    proposeChange.execute({
      ...draft,
      tool: "propose_doc_edit",
      autoApprovable: false,
      conversationId: conversation.id,
    }),
  )

  await runAs(
    database,
    owner.actor,
  )(deleteConversation.execute({ conversationId: conversation.id }))

  const rows = await database.superuser`
    select id from ai_proposals where id = ${outcome.proposalId}`
  expect(rows).toHaveLength(0)
})

test("a doc edit proposal disappears from the list once its doc is hidden from the proposer", async () => {
  const member = await addPerson(database, owner, "Nora", "member")
  const shared = await runAs(
    database,
    owner.actor,
  )(
    importDoc.execute({
      parentId: WORKSPACE_SPACE_ID as EntityId,
      markdown: "# Shared\n\nText Nora could read.",
      title: "Shared",
    }),
  )
  const sharedId = shared.id as DocId
  const conversation = await runAs(
    database,
    member.actor,
  )(createConversation.execute({ title: "Nora's chat" }))
  const draft = await runAs(
    database,
    member.actor,
  )(docEditRequest({ docId: sharedId, markdown: "# Shared\n\nRewritten." }))
  const outcome = await runAs(
    database,
    member.actor,
  )(
    proposeChange.execute({
      ...draft,
      tool: "propose_doc_edit",
      autoApprovable: false,
      conversationId: conversation.id,
    }),
  )
  const listedIds = async (): Promise<ReadonlyArray<string>> =>
    (await runAs(database, member.actor)(listProposals(null))).map((proposal) => proposal.id)
  expect(await listedIds()).toContain(outcome.proposalId)

  await runAs(
    database,
    owner.actor,
  )(setDocRestricted.execute({ docId: sharedId, restricted: true }))

  expect(await listedIds()).not.toContain(outcome.proposalId)
  const error = await runAs(
    database,
    member.actor,
  )(rejectProposal.execute({ proposalId: outcome.proposalId }).pipe(Effect.flip))
  expect(error._tag).toBe("NotFound")
})
