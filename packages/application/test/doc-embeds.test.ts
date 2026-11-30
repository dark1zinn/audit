import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, deleteDoc, setDocRestricted } from "@audit/application/docs/commands"
import { loadDocState, saveDocContent } from "@audit/application/docs/content"
import { readEmbeds } from "@audit/application/docs/embeds"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { backlinks } from "@audit/application/references"
import { createTask } from "@audit/application/tasks/commands"
import { type EmbedTarget, WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { BoardId, DocId, EntityId, ProjectId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person

const spaceId = WORKSPACE_SPACE_ID as EntityId
const MISSING = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" as EntityId

const newDoc = (person: Person, title: string) =>
  runAs(
    database,
    person.actor,
  )(createDoc.execute({ parentId: spaceId, title })).then((doc) => doc.id as DocId)

const save = (person: Person, docId: DocId, content: ReadonlyArray<JsonNode>) =>
  runAs(
    database,
    person.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState({ type: "doc", content }) }))

const text = (value: string): JsonNode => ({ type: "text", text: value })
const paragraph = (value: string, id?: string): JsonNode => ({
  type: "paragraph",
  ...(id === undefined ? {} : { attrs: { id } }),
  content: [text(value)],
})
const heading = (level: number, id: string, value: string): JsonNode => ({
  type: "heading",
  attrs: { level, id },
  content: [text(value)],
})
const embed = (targetId: string, title: string, anchor: string | null = null): JsonNode => ({
  type: "embed",
  attrs: { targetType: "doc", targetId, anchor, title },
})

const read = (person: Person, targets: ReadonlyArray<EmbedTarget>) =>
  runAs(database, person.actor)(readEmbeds(targets))

/** The embed targets stored in a doc, as a client reads them from the content. */
const storedTargets = async (docId: DocId): Promise<EmbedTarget[]> => {
  const state = await runAs(database, owner.actor)(loadDocState(docId))
  const found: EmbedTarget[] = []
  const walk = (node: JsonNode) => {
    if (node.type === "embed" && typeof node.attrs?.targetId === "string") {
      found.push({
        targetId: node.attrs.targetId as EntityId,
        anchor: (node.attrs.anchor as string | null) ?? null,
      })
    }
    node.content?.forEach(walk)
  }
  walk(state.content as JsonNode)
  return found
}

const restrictedDoc = async (title: string, content: ReadonlyArray<JsonNode>) => {
  const docId = await newDoc(owner, title)
  await save(owner, docId, content)
  await runAs(database, owner.actor)(setDocRestricted.execute({ docId, restricted: true }))
  return docId
}

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
})

afterAll(() => database.drop())

describe("embeds", () => {
  test("a doc embeds whole, as a heading's section or as one block", async () => {
    const target = await newDoc(owner, "Handbook")
    await save(owner, target, [
      paragraph("Intro"),
      heading(2, "h-setup", "Setup"),
      paragraph("Install it", "b-install"),
      heading(3, "h-deep", "Deeper"),
      paragraph("Details"),
      heading(2, "h-next", "Next"),
      paragraph("Later"),
    ])

    const [whole, section, block, gone] = await read(member, [
      { targetId: target, anchor: null },
      { targetId: target, anchor: "h-setup" },
      { targetId: target, anchor: "^b-install" },
      { targetId: target, anchor: "^nowhere" },
    ])

    const ids = (answer: typeof whole) =>
      answer?._tag === "DocEmbed"
        ? ((answer.content?.content ?? []) as JsonNode[]).map((node) => node.attrs?.id ?? null)
        : []
    expect(whole).toMatchObject({
      _tag: "DocEmbed",
      title: "Handbook",
      projectKey: null,
      heading: null,
    })
    expect(ids(whole)).toHaveLength(7)
    expect(section).toMatchObject({ _tag: "DocEmbed", anchor: "h-setup", heading: "Setup" })
    expect(ids(section)).toEqual(["h-setup", "b-install", "h-deep", null])
    expect(block).toMatchObject({
      _tag: "DocEmbed",
      heading: null,
      content: { type: "doc", content: [paragraph("Install it", "b-install")] },
    })
    // The caller can read the doc, so a lost anchor is no secret: the doc answers, without content.
    expect(gone).toMatchObject({ _tag: "DocEmbed", title: "Handbook", content: null })
  })

  test("tasks embed as cards with their key", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "OPS", name: "Ops", visibility: "workspace" }))
    const boardId = (await runAs(
      database,
      owner.actor,
    )(defaultBoardId(project.id as ProjectId))) as BoardId
    const task = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Rotate keys" }))

    expect(await read(member, [{ targetId: task.id as EntityId, anchor: null }])).toEqual([
      {
        _tag: "EntityEmbed",
        targetId: task.id as EntityId,
        anchor: null,
        type: "task",
        title: "Rotate keys",
        key: "OPS-1",
        projectKey: "OPS",
        number: 1,
      },
    ])
  })

  test("a hidden, a missing and a deleted target answer the same, whatever the anchor", async () => {
    const secret = await restrictedDoc("Acquisition plan", [
      heading(2, "h-who", "Who we buy"),
      paragraph("Target: Initech", "b-name"),
    ])
    const secretProject = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "HUSH", name: "Hush", visibility: "restricted" }))
    const boardId = (await runAs(
      database,
      owner.actor,
    )(defaultBoardId(secretProject.id as ProjectId))) as BoardId
    const secretTask = await runAs(
      database,
      owner.actor,
    )(createTask.execute({ boardId, title: "Layoffs" }))
    const deleted = await newDoc(owner, "Old plan")
    await save(owner, deleted, [paragraph("Gone")])
    await runAs(database, owner.actor)(deleteDoc.execute({ docId: deleted }))

    const ids = [secret, secretTask.id as EntityId, MISSING, deleted]
    const answers = await read(
      member,
      ids.flatMap((targetId) =>
        [null, "h-who", "^b-name", "^none"].map((anchor) => ({ targetId, anchor })),
      ),
    )
    const masked = JSON.stringify(answers).replaceAll(
      new RegExp(ids.map((id) => id.replaceAll("-", "\\-")).join("|"), "g"),
      "<id>",
    )
    expect(new Set(answers.map((answer) => answer._tag))).toEqual(new Set(["EmbedUnavailable"]))
    expect(masked).not.toMatch(/Acquisition|Initech|Who we buy|Layoffs|Old plan|Gone/)
    // Each target's answers differ only by the anchor the caller sent, never by the target.
    const byTarget = ids.map((_, index) =>
      JSON.stringify(answers.slice(index * 4, index * 4 + 4)).replaceAll(ids[index] ?? "", "<id>"),
    )
    expect(new Set(byTarget).size).toBe(1)

    // The owner sees what Mia cannot.
    const [own] = await read(owner, [{ targetId: secret, anchor: "^b-name" }])
    expect(JSON.stringify(own)).toContain("Initech")
  })

  test("an id carried into a doc the viewer can read stays hidden from that viewer", async () => {
    const secret = await restrictedDoc("Salaries", [paragraph("CEO: 1M", "b-ceo")])
    const host = await newDoc(owner, "Team page")
    await save(owner, host, [paragraph("Public part"), embed(secret, "Salaries", "^b-ceo")])

    const targets = await storedTargets(host)
    expect(targets.map((target) => target.targetId)).toEqual([secret])
    const answers = await read(member, targets)
    expect(answers).toEqual([{ _tag: "EmbedUnavailable", targetId: secret, anchor: "^b-ceo" }])
    expect(JSON.stringify(answers)).not.toContain("CEO")
  })

  test("backlinks list a doc that embeds the target", async () => {
    const target = await newDoc(owner, "Glossary")
    await save(owner, target, [heading(2, "h-terms", "Terms")])
    const source = await newDoc(owner, "Onboarding")
    await save(owner, source, [embed(target, "Glossary", "h-terms")])

    const groups = await runAs(database, member.actor)(backlinks(target))
    expect(groups.flatMap((group) => group.items)).toEqual([
      expect.objectContaining({ sourceId: source, sourceTitle: "Onboarding", kinds: ["embed"] }),
    ])
  })
})
