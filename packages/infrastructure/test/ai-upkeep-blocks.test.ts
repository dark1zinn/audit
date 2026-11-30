import { afterAll, beforeAll, expect, test } from "bun:test"
import { reviewDoc } from "@audit/application/ai/doc-upkeep"
import { AiModels, type AiModelsShape } from "@audit/application/ai/models"
import { approveProposal, listProposals } from "@audit/application/ai/proposals"
import { createDoc } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { createTask } from "@audit/application/tasks/commands"
import { CurrentActor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId, ProjectId } from "@audit/domain/ids"
import { aiProviders, aiSettings, comments, docs } from "@audit/db/schema"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { Db } from "@audit/infrastructure/database"
import { fakeEmbeddingModel, fakeLanguageModel } from "@audit/infrastructure/ai/fake"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { type Person, runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { eq } from "drizzle-orm"
import { Effect } from "effect"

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

const QUOTE = "Sprint 12 is due Friday"
const STALE = `${QUOTE}.`

let database: TestDatabase
let owner: Person
let sourceTaskId: EntityId

const spaceId = WORKSPACE_SPACE_ID as EntityId

const models: AiModelsShape = {
  language: () =>
    fakeLanguageModel(() => ({
      text: JSON.stringify({
        findings: [
          {
            quote: QUOTE,
            replacement: "Sprint 12 is due Monday",
            reason: "The linked task moved the deadline to Monday.",
          },
        ],
      }),
    })),
  embedding: () => fakeEmbeddingModel({ dimensions: 1536 }),
}

const paragraph = (id: string | null, text: string): JsonNode => ({
  type: "paragraph",
  ...(id === null ? {} : { attrs: { id } }),
  content: [{ type: "text", text }],
})

const save = (docId: DocId, content: ReadonlyArray<JsonNode>) =>
  runAs(
    database,
    owner.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState({ type: "doc", content }) }))

/** A doc citing the source task, holding `content`, reviewed once by the upkeep job. */
const reviewedDoc = async (title: string, content: ReadonlyArray<JsonNode>) => {
  const doc = await runAs(database, owner.actor)(createDoc.execute({ parentId: spaceId, title }))
  const docId = doc.id as DocId
  await save(docId, content)
  await database.superuser`
    insert into "references" (source_id, target_id, kind) values (${docId}, ${sourceTaskId}, 'link')`
  await database.runtime.runPromise(
    reviewDoc(docId).pipe(
      Effect.provideService(CurrentActor, system),
      Effect.provideService(AiModels, models),
    ),
  )
  return docId
}

/** The owner's pending upkeep proposals for the doc titled `title`. */
const upkeepProposals = async (title: string) =>
  (await runAs(database, owner.actor)(listProposals(null))).filter(
    (proposal) =>
      proposal.command === "doc.upkeep.apply" && JSON.stringify(proposal.preview).includes(title),
  )

const paragraphs = async (docId: DocId) => {
  const [row] = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db.select().from(docs).where(eq(docs.id, docId)).pipe(Effect.orDie)
    }),
  )
  const content: ReadonlyArray<JsonNode> = Array.isArray(row?.content?.["content"])
    ? row.content["content"]
    : []
  return content.map((node) => [node.attrs?.["id"] ?? null, node.content?.[0]?.text ?? ""])
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const [provider] = yield* db
        .insert(aiProviders)
        .values({ kind: "openai", name: "Test", chatModel: "chat-test" })
        .returning({ id: aiProviders.id })
        .pipe(Effect.orDie)
      yield* db
        .insert(aiSettings)
        .values({
          id: 1,
          enabled: true,
          defaultProviderId: provider!.id,
          allowedRoles: ["owner", "admin", "member", "guest"],
          features: FEATURES,
        })
        .onConflictDoNothing()
        .pipe(Effect.orDie)
    }),
  )
  const project = await runAs(
    database,
    owner.actor,
  )(createProject.execute({ key: "UPK", name: "Upkeep", visibility: "workspace" }))
  const boardId = (await runAs(database, owner.actor)(defaultBoardId(project.id as ProjectId)))!
  sourceTaskId = (
    await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Sprint 12 deadline" }))
  ).id as EntityId
}, 60_000)

afterAll(() => database.drop())

test("an approved upkeep edit lands on the block it was proposed for, even after text moved around it", async () => {
  const docId = await reviewedDoc("Release plan", [paragraph("intro1", STALE)])
  const [proposal] = await upkeepProposals("Release plan")
  if (proposal === undefined) throw new Error("the finding should be proposed")
  expect(proposal.status).toBe("pending")

  const [comment] = await database.superuser`
    select ai, resolved_at from comments where target_id = ${docId}`
  expect(comment?.ai?.blockId).toBe("intro1")
  expect(comment?.resolved_at).toBeNull()

  // Someone adds a paragraph with the same sentence above it: a text search would now hit that one.
  await save(docId, [paragraph("copy01", `${STALE} (quoted)`), paragraph("intro1", STALE)])
  await runAs(database, owner.actor)(approveProposal.execute({ proposalId: proposal.id }))

  expect(await paragraphs(docId)).toEqual([
    ["copy01", `${STALE} (quoted)`],
    ["intro1", "Sprint 12 is due Monday."],
  ])

  // The suggestion comment the fix came from is resolved, with a trail row on the comment.
  const [resolved] = await database.superuser`
    select id, resolved_at from comments where target_id = ${docId}`
  expect(resolved?.resolved_at).not.toBeNull()
  const trail = await database.superuser`
    select id from trail_events
    where entity_id = ${resolved?.id} and action = 'doc.comment.update'`
  expect(trail).toHaveLength(1)
})

test("approval answers Conflict once the block changed, and once it is gone", async () => {
  const edited = await reviewedDoc("Edited plan", [paragraph("block1", STALE)])
  const [first] = await upkeepProposals("Edited plan")
  if (first === undefined) throw new Error("the finding should be proposed")
  await save(edited, [paragraph("block1", `${STALE} Confirmed by the team.`)])
  const changed = await runAs(
    database,
    owner.actor,
  )(approveProposal.execute({ proposalId: first.id }).pipe(Effect.flip))
  expect(changed._tag).toBe("Conflict")
  expect(await paragraphs(edited)).toEqual([["block1", `${STALE} Confirmed by the team.`]])

  const removed = await reviewedDoc("Removed plan", [paragraph("block2", STALE)])
  const [second] = await upkeepProposals("Removed plan")
  if (second === undefined) throw new Error("the finding should be proposed")
  await save(removed, [paragraph("block3", STALE)])
  const gone = await runAs(
    database,
    owner.actor,
  )(approveProposal.execute({ proposalId: second.id }).pipe(Effect.flip))
  expect(gone._tag).toBe("Conflict")
  expect(await paragraphs(removed)).toEqual([["block3", STALE]])
})

test("a finding in a block without an id stays a comment and is not proposed", async () => {
  const docId = await reviewedDoc("Legacy plan", [paragraph(null, STALE)])
  expect(await upkeepProposals("Legacy plan")).toEqual([])
  const rows = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db
        .select({ ai: comments.ai })
        .from(comments)
        .where(eq(comments.targetId, docId))
        .pipe(Effect.orDie)
    }),
  )
  expect(rows).toHaveLength(1)
  expect(rows[0]?.ai?.["blockId"]).toBeNull()
})
