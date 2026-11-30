import { afterAll, beforeAll, expect, test } from "bun:test"
import { runAiAction } from "@audit/application/ai/actions"
import { AiModels, type AiModelsShape } from "@audit/application/ai/models"
import { approveProposal, listProposals } from "@audit/application/ai/proposals"
import { createDoc, grantDocAccess, setDocRestricted } from "@audit/application/docs/commands"
import { saveDocContent } from "@audit/application/docs/content"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { DocId, EntityId } from "@audit/domain/ids"
import { aiProviders, aiSettings, docs } from "@audit/db/schema"
import { extractLinks } from "@audit/editor/links"
import { jsonToState } from "@audit/editor/ydoc"
import { Db } from "@audit/infrastructure/database"
import {
  type FakeReply,
  fakeEmbeddingModel,
  fakeLanguageModel,
} from "@audit/infrastructure/ai/fake"
import { makeTestDatabase, type TestDatabase, type TestServices } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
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

let database: TestDatabase
let owner: Person
let member: Person

const spaceId = WORKSPACE_SPACE_ID as EntityId

/**
 * A model that keeps the passages from sources titled in `keep`, reading the numbered passages
 * out of the prompt as the action writes them, and records every prompt.
 */
const picking = (keep: ReadonlyArray<string>, prompts: Array<string>) => (prompt: string) => {
  prompts.push(prompt)
  const picked = [...prompt.matchAll(/(\d+)\. In \\"([^"\\]+)\\"/g)]
    .filter((match) => keep.includes(match[2] ?? ""))
    .map((match) => Number(match[1]))
  return { text: JSON.stringify({ summary: "Linked the real mentions.", keep: picked }) }
}

const runWith = <A, E>(
  actor: Actor,
  reply: (prompt: string) => FakeReply,
  effect: Effect.Effect<A, E, TestServices | CurrentActor | AiModels>,
) => {
  const models: AiModelsShape = {
    language: () => fakeLanguageModel(reply),
    embedding: () => fakeEmbeddingModel({ dimensions: 1536 }),
  }
  return database.runtime.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provideService(AiModels, models),
    ),
  )
}

const newDoc = async (person: Person, title: string, text: string) => {
  const doc = await runAs(database, person.actor)(createDoc.execute({ parentId: spaceId, title }))
  const docId = doc.id as DocId
  await runAs(
    database,
    person.actor,
  )(
    saveDocContent.execute({
      docId,
      ydocState: jsonToState({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      }),
    }),
  )
  return docId
}

const restrict = (docId: DocId) =>
  runAs(database, owner.actor)(setDocRestricted.execute({ docId, restricted: true }))

const grantViewer = (docId: DocId) =>
  runAs(
    database,
    owner.actor,
  )(
    grantDocAccess.execute({
      docId,
      principalType: "user",
      principalId: member.userId,
      role: "viewer",
    }),
  )

const linkTargets = async (docId: DocId) => {
  const [row] = await runAs(
    database,
    owner.actor,
  )(
    Effect.gen(function* () {
      const db = yield* Db
      return yield* db.select().from(docs).where(eq(docs.id, docId)).pipe(Effect.orDie)
    }),
  )
  return extractLinks(row?.content).map((link) => link.targetId)
}

const linkMentions = (docId: DocId, reply: (prompt: string) => FakeReply) =>
  runWith(member.actor, reply, runAiAction({ surface: "editor", action: "link_mentions", docId }))

const proposalIds = async () =>
  (await runAs(database, member.actor)(listProposals(null))).map((proposal) => proposal.id)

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
}, 60_000)

afterAll(() => database.drop())

test("proposes the mentions the model keeps among docs the person can see and edit; approval links one", async () => {
  const target = await newDoc(owner, "Pangolin ledger", "The ledger itself.")
  const sales = await newDoc(owner, "Sales notes", "We reconciled the pangolin ledger today.")
  const zoo = await newDoc(owner, "Zoo notes", "The Pangolin ledger of animal feedings.")
  const secret = await newDoc(owner, "Board minutes", "The pangolin ledger hides a deficit.")
  const readOnly = await newDoc(owner, "Audit memo", "Check the pangolin ledger twice.")
  await restrict(secret)
  await restrict(readOnly)
  await grantViewer(readOnly)

  const prompts: Array<string> = []
  const result = await linkMentions(target, picking(["Sales notes"], prompts))

  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("Sales notes")
  expect(prompts[0]).toContain("Zoo notes")
  // Neither a doc the person cannot see nor one they may only read reaches the model.
  expect(prompts[0]).not.toContain("Board minutes")
  expect(prompts[0]).not.toContain("deficit")
  expect(prompts[0]).not.toContain("Audit memo")
  expect(result.proposals).toHaveLength(1)

  const [proposal] = (await runAs(database, member.actor)(listProposals(null))).filter(
    (row) => row.id === result.proposals[0],
  )
  if (proposal === undefined) throw new Error("the kept mention should be proposed")
  expect(proposal.status).toBe("pending")
  expect(JSON.stringify(proposal.preview)).toContain("Sales notes")
  expect(await linkTargets(sales)).toEqual([])

  await runAs(database, member.actor)(approveProposal.execute({ proposalId: proposal.id }))
  expect(await linkTargets(sales)).toEqual([target])
  expect(await linkTargets(zoo)).toEqual([])
})

test("a doc the person cannot see answers NotFound and the model is never called", async () => {
  const hidden = await newDoc(owner, "Quiet ledger", "Private.")
  await newDoc(owner, "Mentions it", "About the quiet ledger.")
  await restrict(hidden)
  const prompts: Array<string> = []
  const error = await linkMentions(hidden, picking([], prompts)).catch((cause: unknown) => cause)
  expect(String(error)).toContain("NotFound")
  expect(prompts).toEqual([])
})

test("a proposal disappears once its source is hidden, and approval re-checks edit rights", async () => {
  const target = await newDoc(owner, "Heron budget", "Numbers.")
  const first = await newDoc(owner, "Planning one", "The heron budget grew.")
  const second = await newDoc(owner, "Planning two", "The heron budget shrank.")
  const result = await linkMentions(target, picking(["Planning one", "Planning two"], []))
  expect(result.proposals).toHaveLength(2)
  const proposals = await runAs(database, member.actor)(listProposals(null))
  const [one, two] = ["Planning one", "Planning two"].map(
    (title) =>
      proposals.find(
        (row) =>
          result.proposals.includes(row.id) &&
          JSON.stringify(row.preview).includes(`in \\"${title}`),
      )?.id,
  )
  if (one === undefined || two === undefined) throw new Error("both mentions should be proposed")

  // Hidden from the proposer: listed like a missing proposal, and approving it reads as missing.
  await restrict(first)
  expect(await proposalIds()).not.toContain(one)
  const hidden = await runAs(
    database,
    member.actor,
  )(approveProposal.execute({ proposalId: one }).pipe(Effect.flip))
  expect(hidden._tag).toBe("NotFound")

  // Still readable but no longer editable: the link command refuses, nothing changes.
  await restrict(second)
  await grantViewer(second)
  expect(await proposalIds()).toContain(two)
  const refused = await runAs(
    database,
    member.actor,
  )(approveProposal.execute({ proposalId: two }).pipe(Effect.flip))
  expect(refused._tag).toBe("Forbidden")
  expect(await linkTargets(second)).toEqual([])
})
