import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDoc, grantDocAccess, setDocRestricted } from "@audit/application/docs/commands"
import { loadDocState, saveDocContent } from "@audit/application/docs/content"
import { graph } from "@audit/application/graph/queries"
import { linkUnlinkedMention, unlinkedMentions } from "@audit/application/graph/unlinked"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { backlinks } from "@audit/application/references"
import { createTask } from "@audit/application/tasks/commands"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { Graph, GraphQuery } from "@audit/domain/graph/schema"
import type { BoardId, DocId, EntityId, ProjectId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, exitAs, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"
import { Cause, Exit } from "effect"

let database: TestDatabase
let owner: Person
let member: Person

const spaceId = WORKSPACE_SPACE_ID as EntityId

const newDoc = (person: Person, title: string, parentId: EntityId = spaceId) =>
  runAs(
    database,
    person.actor,
  )(createDoc.execute({ parentId, title })).then((doc) => doc.id as DocId)

const save = (person: Person, docId: DocId, content: ReadonlyArray<JsonNode>) =>
  runAs(
    database,
    person.actor,
  )(saveDocContent.execute({ docId, ydocState: jsonToState({ type: "doc", content }) }))

const text = (value: string): JsonNode => ({ type: "text", text: value })
const paragraph = (...content: ReadonlyArray<JsonNode>): JsonNode => ({
  type: "paragraph",
  content,
})
const link = (targetId: string, title: string, targetType = "doc"): JsonNode => ({
  type: "wikilink",
  attrs: { targetType, targetId, anchor: null, alias: null, title },
})
const mention = (id: string, label: string): JsonNode => ({
  type: "mention",
  attrs: { id, type: "user", label },
})

const restrict = (docId: DocId) =>
  runAs(database, owner.actor)(setDocRestricted.execute({ docId, restricted: true }))

const graphAs = (person: Person, query: GraphQuery) =>
  runAs(database, person.actor)(graph(query)) as Promise<Graph>

const ids = (result: Graph) => result.nodes.map((node) => node.id).toSorted()
const edgeKeys = (result: Graph) =>
  result.edges.map((edge) => `${edge.source}>${edge.target}:${edge.kind}`).toSorted()

const tag = async (entityId: string, path: string) => {
  await database.superuser`insert into tags (path) values (${path}) on conflict do nothing`
  await database.superuser`
    insert into entity_tags (entity_id, tag_id)
    select ${entityId}::uuid, id from tags where path = ${path}`
}

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
})

afterAll(() => database.drop())

describe("graph", () => {
  test("local graph: depth 1 and 2, people, tasks and tags, nothing the viewer cannot see", async () => {
    const hub = await newDoc(owner, "Hub")
    const near = await newDoc(owner, "Near")
    const far = await newDoc(owner, "Far")
    const secret = await newDoc(owner, "Secret plan")
    const behindSecret = await newDoc(owner, "Behind the secret")
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "GRA", name: "Graph" }))
    const boardId = (await runAs(
      database,
      owner.actor,
    )(defaultBoardId(project.id as ProjectId))) as BoardId
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Ship" }))

    await save(owner, near, [paragraph(text("To "), link(hub, "Hub"), link(far, "Far"))])
    await save(owner, hub, [
      paragraph(mention(member.userId, "Mia"), link(task.id, "GRA-1", "task")),
    ])
    await save(owner, secret, [paragraph(link(hub, "Hub"), link(behindSecret, "Behind"))])
    await restrict(secret)
    await tag(hub, "area/ops")
    await tag(far, "area/ops")
    await tag(secret, "area/secret")

    const ownerOne = await graphAs(owner, { root: hub })
    expect(ids(ownerOne)).toEqual(
      [hub, near, secret, member.userId, task.id, "tag:area/ops"].toSorted(),
    )

    const one = await graphAs(member, { root: hub })
    expect(ids(one)).toEqual([hub, near, member.userId, task.id, "tag:area/ops"].toSorted())
    expect(one.nodes.find((node) => node.id === hub)?.depth).toBe(0)
    expect(one.nodes.find((node) => node.id === task.id)?.ref?.key).toBe("GRA-1")
    expect(edgeKeys(one)).toEqual(
      [
        `${near}>${hub}:wikilink`,
        `${hub}>${member.userId}:mention`,
        `${hub}>${task.id}:wikilink`,
        `${hub}>tag:area/ops:tag`,
      ].toSorted(),
    )

    // Depth 2 reaches Far through Near and through the shared tag, never through the hidden doc.
    const two = await graphAs(member, { root: hub, depth: 2 })
    expect(ids(two)).toEqual([hub, near, far, member.userId, task.id, "tag:area/ops"].toSorted())
    expect(two.nodes.find((node) => node.id === far)?.depth).toBe(2)
    const serialized = JSON.stringify(two)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain(behindSecret)
    expect(serialized).not.toContain("Secret plan")
    expect(serialized).not.toContain("area/secret")

    // Types narrow the walk: only docs.
    const docsOnly = await graphAs(member, { root: hub, depth: 2, types: "doc" })
    expect(ids(docsOnly)).toEqual([hub, near, far].toSorted())
  })

  test("a root the viewer cannot see answers like a missing one", async () => {
    const hidden = await newDoc(owner, "Hidden root")
    await restrict(hidden)
    const missing = "01900000-0000-7000-8000-000000000000" as EntityId
    const hiddenExit = await exitAs(database, member.actor)(graph({ root: hidden }))
    const missingExit = await exitAs(database, member.actor)(graph({ root: missing }))
    expect(failureTag(hiddenExit)).toMatchObject({ _tag: "NotFound", entity: "entity" })
    expect(failureTag(missingExit)).toMatchObject({ _tag: "NotFound", entity: "entity" })
  })

  test("global graph of a project: filters by folder, tag and date; caps with truncated", async () => {
    const project = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "GLB", name: "Global" }))
    const projectId = project.id as EntityId
    const folder = await newDoc(owner, "Folder", projectId)
    const inside = await newDoc(owner, "Inside", folder)
    const outside = await newDoc(owner, "Outside", projectId)
    const hidden = await newDoc(owner, "Hidden in project", projectId)
    await save(owner, inside, [paragraph(link(outside, "Outside"), mention(member.userId, "Mia"))])
    await save(owner, hidden, [paragraph(link(outside, "Outside"))])
    await restrict(hidden)
    await tag(inside, "topic")
    await tag(hidden, "topic/sub")

    const all = await graphAs(member, { projectId: project.id as ProjectId })
    expect(ids(all)).toEqual([folder, inside, outside, member.userId, "tag:topic"].toSorted())
    expect(all.truncated).toBe(false)
    expect(JSON.stringify(all)).not.toContain(hidden)
    expect(JSON.stringify(all)).not.toContain("topic/sub")

    const inFolder = await graphAs(member, { projectId: project.id as ProjectId, folder })
    expect(ids(inFolder)).toEqual([folder, inside, member.userId, "tag:topic"].toSorted())

    const tagged = await graphAs(member, {
      projectId: project.id as ProjectId,
      tag: "#Topic",
      types: "doc,tag",
    })
    expect(ids(tagged)).toEqual([inside, "tag:topic"].toSorted())

    const future = await graphAs(member, { projectId: project.id as ProjectId, from: "2999-01-01" })
    expect(future.nodes).toEqual([])
    const today = new Date().toISOString().slice(0, 10)
    const recent = await graphAs(member, {
      projectId: project.id as ProjectId,
      from: today,
      to: today,
      types: "doc",
    })
    expect(ids(recent)).toEqual([folder, inside, outside].toSorted())

    const capped = await graphAs(member, { projectId: project.id as ProjectId, limit: 2 })
    expect(capped.nodes).toHaveLength(2)
    expect(capped.truncated).toBe(true)
    // Hidden docs never count toward the cap: three visible docs, so a cap of three is enough.
    const exact = await graphAs(member, {
      projectId: project.id as ProjectId,
      types: "doc",
      limit: 3,
    })
    expect(exact.truncated).toBe(false)
  })

  test("a project or folder the viewer cannot see answers like a missing one", async () => {
    const secretProject = await runAs(
      database,
      owner.actor,
    )(createProject.execute({ key: "HID", name: "Hidden", visibility: "restricted" }))
    const missing = "01900000-0000-7000-8000-000000000001" as ProjectId
    for (const projectId of [secretProject.id as ProjectId, missing]) {
      const exit = await exitAs(database, member.actor)(graph({ projectId }))
      expect(failureTag(exit)).toMatchObject({ _tag: "NotFound", entity: "project" })
    }
    const folder = await newDoc(owner, "Hidden folder")
    await restrict(folder)
    const exit = await exitAs(database, member.actor)(graph({ folder }))
    expect(failureTag(exit)).toMatchObject({ _tag: "NotFound", entity: "doc" })
  })

  test("unknown node types are refused", async () => {
    const exit = await exitAs(database, member.actor)(graph({ types: "doc,comment" }))
    expect(failureTag(exit)).toMatchObject({ _tag: "ValidationError", field: "types" })
  })
})

describe("unlinked mentions", () => {
  test("lists docs naming the title or an alias, not linking it, visible to the viewer", async () => {
    const target = await newDoc(owner, "Pricing model")
    await database.superuser`update docs set aliases = '{"Tariffs"}' where id = ${target}`
    const plain = await newDoc(owner, "Sales notes")
    const viaAlias = await newDoc(owner, "Finance notes")
    const linked = await newDoc(owner, "Already linked")
    const inCode = await newDoc(owner, "Code only")
    const partial = await newDoc(owner, "Partial word")
    const secret = await newDoc(owner, "Secret notes")
    const readOnly = await newDoc(owner, "Read only notes")
    await save(owner, plain, [paragraph(text("We revised the pricing model last week."))])
    await save(owner, viaAlias, [paragraph(text("New tariffs apply."))])
    await save(owner, linked, [
      paragraph(text("Pricing model is in "), link(target, "Pricing model")),
    ])
    await save(owner, inCode, [
      { type: "codeBlock", attrs: { language: null }, content: [text("pricing model")] },
      paragraph(text("x "), { type: "text", text: "pricing model", marks: [{ type: "code" }] }),
    ])
    await save(owner, partial, [paragraph(text("pricing modeling is hard"))])
    await save(owner, secret, [paragraph(text("The Pricing model leaks."))])
    await save(owner, readOnly, [paragraph(text("See pricing model."))])
    await restrict(secret)
    await restrict(readOnly)
    await runAs(
      database,
      owner.actor,
    )(
      grantDocAccess.execute({
        docId: readOnly,
        principalType: "user",
        principalId: member.userId,
        role: "viewer",
      }),
    )

    const hits = await runAs(database, member.actor)(unlinkedMentions(target))
    const bySource = new Map(hits.map((hit) => [hit.sourceId, hit]))
    expect([...bySource.keys()].toSorted()).toEqual([plain, viaAlias, readOnly].toSorted())
    expect(bySource.get(plain)).toMatchObject({
      text: "pricing model",
      snippet: "We revised the pricing model last week.",
      count: 1,
      canLink: true,
    })
    expect(bySource.get(viaAlias)?.text).toBe("tariffs")
    expect(bySource.get(readOnly)?.canLink).toBe(false)
    expect(JSON.stringify(hits)).not.toContain(secret)
    expect(JSON.stringify(hits)).not.toContain("leaks")

    const ownerHits = await runAs(database, owner.actor)(unlinkedMentions(target))
    expect(ownerHits.map((hit) => hit.sourceId)).toContain(secret)
  })

  test("a doc the viewer cannot see has no unlinked mentions, like a missing one", async () => {
    const hidden = await newDoc(owner, "Hidden target")
    await restrict(hidden)
    const exit = await exitAs(database, member.actor)(unlinkedMentions(hidden))
    expect(failureTag(exit)).toMatchObject({ _tag: "NotFound", entity: "doc" })
  })

  test("linking turns the first occurrence into a wikilink, recorded on the source", async () => {
    const target = await newDoc(owner, "Launch checklist")
    const source = await newDoc(member, "Weekly sync")
    await save(member, source, [
      paragraph(
        { type: "text", text: "Review the ", marks: [{ type: "bold" }] },
        text("launch checklist today, then the Launch checklist again."),
      ),
    ])

    await runAs(
      database,
      member.actor,
    )(linkUnlinkedMention.execute({ docId: target, sourceId: source }))

    const state = await runAs(database, member.actor)(loadDocState(source))
    expect((state.content as JsonNode).content?.[0]?.content).toEqual([
      { type: "text", text: "Review the ", marks: [{ type: "bold" }] },
      {
        type: "wikilink",
        attrs: {
          targetType: "doc",
          targetId: target,
          anchor: null,
          alias: "launch checklist",
          title: "Launch checklist",
        },
      },
      { type: "text", text: " today, then the Launch checklist again." },
    ])
    const groups = await runAs(database, member.actor)(backlinks(target as EntityId))
    expect(groups.flatMap((group) => group.items.map((item) => item.sourceId))).toEqual([source])
    const trail = await database.superuser<{ action: string; target: string | null }[]>`
      select action, meta->'details'->>'targetId' as target from trail_events
      where entity_id = ${source} and action = 'doc.mention_linked'`
    expect(trail).toHaveLength(1)
    expect(trail[0]?.target).toBe(target)
    // The source now links the target, so it is no longer an unlinked mention.
    const after = await runAs(database, member.actor)(unlinkedMentions(target))
    expect(after.map((hit) => hit.sourceId)).not.toContain(source)
  })

  test("linking needs edit rights on the source and sight of the target", async () => {
    const target = await newDoc(owner, "Hidden roadmap")
    const source = await newDoc(owner, "Public notes")
    await save(owner, source, [paragraph(text("The hidden roadmap is secret."))])
    await restrict(target)
    const hiddenTarget = await exitAs(
      database,
      member.actor,
    )(linkUnlinkedMention.execute({ docId: target, sourceId: source }))
    expect(failureTag(hiddenTarget)).toMatchObject({ _tag: "NotFound" })

    const visible = await newDoc(owner, "Visible roadmap")
    const viewerOnly = await newDoc(owner, "Viewer only")
    await save(owner, viewerOnly, [paragraph(text("The visible roadmap."))])
    await restrict(viewerOnly)
    await runAs(
      database,
      owner.actor,
    )(
      grantDocAccess.execute({
        docId: viewerOnly,
        principalType: "user",
        principalId: member.userId,
        role: "viewer",
      }),
    )
    const forbidden = await exitAs(
      database,
      member.actor,
    )(linkUnlinkedMention.execute({ docId: visible, sourceId: viewerOnly }))
    expect(failureTag(forbidden)).toMatchObject({ _tag: "Forbidden" })

    const nothingLeft = await exitAs(
      database,
      owner.actor,
    )(linkUnlinkedMention.execute({ docId: visible, sourceId: source }))
    expect(failureTag(nothingLeft)).toMatchObject({ _tag: "Conflict" })
  })
})
