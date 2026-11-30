import { afterAll, beforeAll, expect, test } from "bun:test"
import { chatTurn } from "@audit/application/ai/assistant"
import { createConversation } from "@audit/application/ai/conversations"
import { AiModels, type AiModelsShape } from "@audit/application/ai/models"
import { retrieveContext } from "@audit/application/ai/retrieval"
import { syncEntity } from "@audit/application/ai/sync"
import { importDoc } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { aiMessages, aiProviders, aiSettings } from "@audit/db/schema"
import { extractLinks } from "@audit/editor/links"
import { markdownToJson } from "@audit/editor/markdown"
import { jsonToState } from "@audit/editor/ydoc"
import { Db } from "@audit/infrastructure/database"
import { fakeEmbeddingModel, fakeLanguageModel } from "@audit/infrastructure/ai/fake"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace, system } from "@audit/testkit/fixtures"
import { and, eq } from "drizzle-orm"
import { Effect, Stream } from "effect"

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
let member: Person

const runWith = <A, E>(
  actor: Actor,
  reply: string,
  effect: Effect.Effect<A, E, TestServices | CurrentActor | AiModels>,
) => {
  const models: AiModelsShape = {
    language: () => fakeLanguageModel(() => ({ text: reply })),
    embedding: () => fakeEmbeddingModel({ dimensions: 1536 }),
  }
  return database.runtime.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provideService(AiModels, models),
    ),
  )
}

const fieldOf = (input: unknown, key: string): unknown =>
  typeof input === "object" && input !== null ? Reflect.get(input, key) : undefined

const save = (docId: DocId, markdown: string) =>
  runAs(
    database,
    owner.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState(markdownToJson(markdown)) }))

const sectionOf = async (query: string, docId: DocId) => {
  await runWith(system, "", syncEntity(docId as EntityId))
  const chunks = await runWith(member.actor, "", retrieveContext(query, {}, { limit: 10 }))
  return chunks.find((chunk) => chunk.entityId === docId && chunk.text.includes(query))
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      const [provider] = yield* db
        .insert(aiProviders)
        .values({
          kind: "openai",
          name: "Test",
          chatModel: "chat-test",
          embeddingModel: "embed-test",
          embeddingDimensions: 1536,
        })
        .returning({ id: aiProviders.id })
        .pipe(Effect.orDie)
      yield* db
        .insert(aiSettings)
        .values({
          id: 1,
          enabled: true,
          defaultProviderId: provider!.id,
          embeddingProviderId: provider!.id,
          allowedRoles: ["owner", "admin", "member", "guest"],
          features: FEATURES,
        })
        .onConflictDoNothing()
        .pipe(Effect.orDie)
    }),
  )
}, 60_000)

afterAll(() => database.drop())

test("a doc chunk carries its heading anchor, kept current when only the heading id changes", async () => {
  const doc = await runAs(
    database,
    owner.actor,
  )(
    importDoc.execute({
      parentId: WORKSPACE_SPACE_ID as EntityId,
      title: "Roadmap",
      markdown: "Intro text.\n\n# Goals\n\nPangolin quarterly target.",
    }),
  )
  const docId = doc.id as DocId
  const before = await sectionOf("Pangolin quarterly", docId)
  expect(before?.heading).toBe("Goals")
  expect(before?.anchor).toBeNull()

  // The heading gets an id; the chunk text, and so its hash, stays the same.
  await save(docId, "Intro text.\n\n# Goals ^goals1\n\nPangolin quarterly target.")
  const after = await sectionOf("Pangolin quarterly", docId)
  expect(after?.text).toBe(before?.text)
  expect(after?.anchor).toBe("goals1")
  const [link] = extractLinks(markdownToJson(after?.cite ?? ""))
  expect(link).toMatchObject({ targetType: "doc", targetId: docId, anchor: "goals1" })
  expect(after?.cite?.startsWith("[[Roadmap#Goals]]")).toBe(true)
})

test("an answer citing a search result stores a live [[Doc#Heading]] link", async () => {
  const doc = await runAs(
    database,
    owner.actor,
  )(
    importDoc.execute({
      parentId: WORKSPACE_SPACE_ID as EntityId,
      title: "Heron plan",
      markdown: "# Budget ^budget1\n\nHeron spending cap.",
    }),
  )
  const docId = doc.id as DocId
  const hit = await sectionOf("Heron spending", docId)
  if (hit?.cite == null) throw new Error("the doc chunk should be cited")
  const conversation = await runAs(
    database,
    member.actor,
  )(createConversation.execute({ title: "Cite" }))
  await runWith(
    member.actor,
    `The cap is set in ${hit.cite}.`,
    chatTurn({ conversationId: conversation.id, text: "Where is the cap?" }).pipe(
      Stream.runCollect,
    ),
  )
  const [stored] = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db
        .select({ parts: aiMessages.parts })
        .from(aiMessages)
        .where(
          and(eq(aiMessages.conversationId, conversation.id), eq(aiMessages.role, "assistant")),
        )
        .pipe(Effect.orDie)
    }),
  )
  const parts: ReadonlyArray<unknown> = Array.isArray(stored?.parts) ? stored.parts : []
  const [link] = extractLinks(markdownToJson(String(fieldOf(parts[0], "text") ?? "")))
  expect(link).toMatchObject({ targetType: "doc", targetId: docId, anchor: "budget1" })
})
