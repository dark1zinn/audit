import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  createDoc,
  importDoc,
  setDocProperties,
  setDocRestricted,
} from "@audit/application/docs/commands"
import { exportDoc, saveDocContent } from "@audit/application/docs/content"
import { openDailyNote } from "@audit/application/docs/daily"
import { EventBus } from "@audit/application/shared/event-bus"
import { CurrentActor } from "@audit/domain/actor"
import type { DomainEvent } from "@audit/domain/events"
import { Effect } from "effect"
import { createProject } from "@audit/application/projects/commands"
import { defaultBoardId } from "@audit/application/projects/read"
import { search, switchDocs } from "@audit/application/search/queries"
import { suggestTags, taggedItems, tagTree } from "@audit/application/tags/tags"
import { createTask, deleteTask, updateTask } from "@audit/application/tasks/commands"
import { boardView, listTasks, taskDetail } from "@audit/application/tasks/queries"
import { WORKSPACE_SPACE_ID } from "@audit/domain/docs/schema"
import type { BoardId, DocId, EntityId, ProjectId, TaskId } from "@audit/domain/ids"
import type { JsonNode } from "@audit/editor/json"
import { jsonToState } from "@audit/editor/ydoc"
import { makeTestDatabase, type TestDatabase } from "@audit/testkit/database"
import { addPerson, type Person, runAs, setupWorkspace } from "@audit/testkit/fixtures"

let database: TestDatabase
let owner: Person
let member: Person
let projectId: ProjectId
let boardId: BoardId
let hiddenBoardId: BoardId

const space = WORKSPACE_SPACE_ID as EntityId

const text = (value: string): JsonNode => ({ type: "text", text: value })
const tag = (path: string): JsonNode => ({ type: "tag", attrs: { path } })
const doc = (...inline: ReadonlyArray<JsonNode>): JsonNode => ({
  type: "doc",
  content: [{ type: "paragraph", content: inline }],
})

const newDoc = (person: Person, title: string) =>
  runAs(
    database,
    person.actor,
  )(createDoc.execute({ parentId: space, title })).then((created) => created.id as DocId)

const save = (person: Person, docId: DocId, json: JsonNode) =>
  runAs(database, person.actor)(saveDocContent.execute({ docId, ydocState: jsonToState(json) }))

const tagsOf = async (entityId: string): Promise<string[]> =>
  (
    await database.superuser<Array<{ path: string }>>`
      select t.path from entity_tags et join tags t on t.id = et.tag_id
      where et.entity_id = ${entityId} order by t.path`
  ).map((row) => row.path)

const detail = (taskId: string) => runAs(database, owner.actor)(taskDetail(taskId as TaskId))

const update = async (
  taskId: string,
  patch: { readonly description?: JsonNode | null; readonly tags?: ReadonlyArray<string> },
) =>
  runAs(
    database,
    owner.actor,
  )(
    updateTask.execute({
      taskId: taskId as TaskId,
      ...(patch.description === undefined
        ? {}
        : { description: patch.description as Record<string, unknown> | null }),
      ...(patch.tags === undefined ? {} : { tags: patch.tags }),
    }),
  )

beforeAll(async () => {
  database = await makeTestDatabase()
  owner = await setupWorkspace(database)
  member = await addPerson(database, owner, "Mia", "member")
  const as = runAs(database, owner.actor)
  const project = await as(createProject.execute({ key: "TAG", name: "Tagged" }))
  projectId = project.id as ProjectId
  boardId = (await as(defaultBoardId(projectId))) as BoardId
  const hidden = await as(
    createProject.execute({ key: "HID", name: "Hidden", visibility: "restricted" }),
  )
  hiddenBoardId = (await as(defaultBoardId(hidden.id as ProjectId))) as BoardId
})

afterAll(() => database.drop())

describe("doc tags", () => {
  test("a save makes the doc's tags exactly the #tags in its body", async () => {
    const docId = await newDoc(owner, "Release notes")
    await save(owner, docId, doc(text("Ships "), tag("release/q3"), text(" and "), tag("ops")))
    expect(await tagsOf(docId)).toEqual(["ops", "release/q3"])

    await save(owner, docId, doc(text("Only "), tag("ops"), text(" "), tag("ops")))
    expect(await tagsOf(docId)).toEqual(["ops"])

    await save(owner, docId, doc(text("No tags left")))
    expect(await tagsOf(docId)).toEqual([])
  })

  test("front matter tags become the doc's tags property on import and front matter on export", async () => {
    const markdown = "---\ntags:\n  - vault/notes\n  - inline\n---\nBody with #inline and #body.\n"
    const imported = await runAs(
      database,
      owner.actor,
    )(
      importDoc.execute({
        parentId: space,
        title: "From a vault",
        markdown:
          '---\ntags: [Vault/Notes, "#inline", not valid!]\n---\nBody with #inline and #body.\n',
      }),
    )
    const docId = imported.id as DocId
    expect(imported.properties).toEqual({
      tags: { type: "list", value: ["vault/notes", "inline"] },
    })
    expect(await tagsOf(docId)).toEqual(["body", "inline", "vault/notes"])

    const exported = await runAs(database, owner.actor)(exportDoc(docId, "md"))
    expect(exported.body).toBe(markdown)

    // The export imports back to the same doc, byte for byte.
    const again = await runAs(
      database,
      owner.actor,
    )(importDoc.execute({ parentId: space, title: "Again", markdown: exported.body }))
    expect(await tagsOf(again.id)).toEqual(["body", "inline", "vault/notes"])
    expect((await runAs(database, owner.actor)(exportDoc(again.id as DocId, "md"))).body).toBe(
      markdown,
    )
  })

  test("the tags property is the doc's tag field: set, normalised and removed there", async () => {
    const docId = await newDoc(owner, "Field")
    await save(owner, docId, doc(text("Body "), tag("body")))
    const as = runAs(database, owner.actor)
    const node = await as(
      setDocProperties.execute({
        docId,
        properties: { tags: { type: "list", value: ["#Field/One", "body"] } },
      }),
    )
    expect(node.properties).toEqual({ tags: { type: "list", value: ["field/one", "body"] } })
    expect(await tagsOf(docId)).toEqual(["body", "field/one"])

    // A body tag stays while the body writes it; a property-only tag goes with the property.
    await as(setDocProperties.execute({ docId, properties: {} }))
    expect(await tagsOf(docId)).toEqual(["body"])

    await expect(
      as(
        setDocProperties.execute({
          docId,
          properties: { tags: { type: "list", value: ["not a tag"] } },
        }),
      ),
    ).rejects.toThrow()
    await expect(
      as(setDocProperties.execute({ docId, properties: { tags: { type: "text", value: "x" } } })),
    ).rejects.toThrow()
    expect(await tagsOf(docId)).toEqual(["body"])
  })
})

describe("task tags: the description's #tags and the tag field are one set", () => {
  test("description #tags add and remove tags; the field adds tags without touching it", async () => {
    const task = await runAs(
      database,
      owner.actor,
    )(
      createTask.execute({
        boardId,
        title: "Ship it",
        description: doc(text("Part of "), tag("release/q3")) as Record<string, unknown>,
        tags: ["ops"],
      }),
    )
    expect(task.tags).toEqual(["ops", "release/q3"])

    // The field adds a tag; the description is left as it was.
    const added = await update(task.id, { tags: ["ops", "release/q3", "backend"] })
    expect(added.tags).toEqual(["backend", "ops", "release/q3"])
    expect((await detail(task.id)).description).toEqual(
      doc(text("Part of "), tag("release/q3")) as Record<string, unknown>,
    )

    // Writing a #tag in the description adds it; deleting the last one removes it, even when the
    // field had added it too.
    await update(task.id, { description: doc(text("Now "), tag("backend"), text(" "), tag("ux")) })
    expect(await tagsOf(task.id)).toEqual(["backend", "ops", "ux"])
    await update(task.id, { description: doc(text("Now "), tag("ux")) })
    expect(await tagsOf(task.id)).toEqual(["ops", "ux"])
  })

  test("removing a tag in the field turns its #tag in the description into text", async () => {
    const task = await runAs(
      database,
      owner.actor,
    )(
      createTask.execute({
        boardId,
        title: "Unlink",
        description: doc(text("See "), tag("design")) as Record<string, unknown>,
      }),
    )
    expect(task.tags).toEqual(["design"])
    const updated = await update(task.id, { tags: [] })
    expect(updated.tags).toEqual([])
    expect((await detail(task.id)).description).toEqual(
      doc(text("See "), text("#design")) as Record<string, unknown>,
    )
  })

  test("the tag field refuses invalid paths", async () => {
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Bad" }))
    await expect(
      runAs(
        database,
        owner.actor,
      )(updateTask.execute({ taskId: task.id as TaskId, tags: ["Not Valid"] })),
    ).rejects.toThrow()
    expect(await tagsOf(task.id)).toEqual([])
  })

  test("list and board filters keep tasks carrying a tag or a tag nested under it", async () => {
    const as = runAs(database, owner.actor)
    const a = await as(createTask.execute({ boardId, title: "Filter A", tags: ["area/sub"] }))
    const b = await as(createTask.execute({ boardId, title: "Filter B", tags: ["area"] }))
    await as(createTask.execute({ boardId, title: "Filter C", tags: ["areas"] }))
    const titles = (groups: ReadonlyArray<{ tasks: ReadonlyArray<{ title: string }> }>) =>
      groups.flatMap((group) => group.tasks.map((card) => card.title)).toSorted()

    const byField = await as(listTasks(projectId, { tag: "area" }))
    expect(titles(byField.groups)).toEqual(["Filter A", "Filter B"])
    const byText = await as(listTasks(projectId, { text: "tag:area/sub" }))
    expect(titles(byText.groups)).toEqual(["Filter A"])
    const both = await as(listTasks(projectId, { text: "Filter tag:area" }))
    expect(titles(both.groups)).toEqual(["Filter A", "Filter B"])

    const board = await as(boardView(boardId, { tag: "area/sub" }))
    expect(board.columns.flatMap((column) => column.tasks.map((card) => card.id))).toEqual([a.id])
    expect(board.columns.reduce((sum, column) => sum + column.taskCount, 0)).toBe(1)
    expect(b.tags).toEqual(["area"])
  })
})

describe("tag changes and other content writers", () => {
  test("a tag change announces TagsChanged naming the entity, not the tag", async () => {
    const task = await runAs(database, owner.actor)(createTask.execute({ boardId, title: "Ann" }))
    const published: Array<DomainEvent> = []
    await database.runtime.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus
        const capturing = EventBus.of({
          ...bus,
          publish: (events) => Effect.sync(() => published.push(...events)),
        })
        yield* updateTask
          .execute({ taskId: task.id as TaskId, tags: ["announced"] })
          .pipe(Effect.provideService(EventBus, capturing))
        // Saving the same set again changes nothing and announces nothing.
        yield* updateTask
          .execute({ taskId: task.id as TaskId, tags: ["announced"] })
          .pipe(Effect.provideService(EventBus, capturing))
      }).pipe(Effect.provideService(CurrentActor, owner.actor)),
    )
    expect(published.filter((event) => event._tag === "TagsChanged")).toEqual([
      { _tag: "TagsChanged", entityId: task.id, projectId, actorId: null, version: null },
    ])
  })

  test("a daily note made from the template stores its anchors like any saved content", async () => {
    const note = await runAs(database, member.actor)(openDailyNote({ date: "2026-03-04" }))
    const anchors = await database.superuser<Array<{ kind: string; text: string }>>`
      select kind, text from doc_anchors where doc_id = ${note.id} order by position`
    expect(anchors.map((row) => [row.kind, row.text])).toEqual([
      ["heading", "2026-03-04"],
      ["heading", "Focus"],
      ["heading", "Notes"],
      ["heading", "Log"],
    ])
  })
})

describe("tag reads only count and list what the viewer can see", () => {
  let openDoc: DocId
  let openTask: TaskId

  beforeAll(async () => {
    const as = runAs(database, owner.actor)
    openDoc = await newDoc(owner, "Visible plan")
    await save(owner, openDoc, doc(tag("plan/open")))
    openTask = (await as(createTask.execute({ boardId, title: "Visible task", tags: ["plan"] })))
      .id as TaskId

    // Hidden from Mia: a restricted doc and a task in a restricted project, under `plan` and
    // under a tag only they carry.
    const secretDoc = await newDoc(owner, "Acquisition")
    await save(owner, secretDoc, doc(tag("plan/secret"), text(" "), tag("merger")))
    await as(setDocRestricted.execute({ docId: secretDoc, restricted: true }))
    await as(
      createTask.execute({ boardId: hiddenBoardId, title: "Layoffs", tags: ["plan", "merger"] }),
    )
    // A deleted task's tags count for nobody.
    const gone = await as(createTask.execute({ boardId, title: "Gone", tags: ["plan/gone"] }))
    await as(deleteTask.execute({ taskId: gone.id as TaskId }))
  })

  const counts = async (person: Person) =>
    Object.fromEntries(
      (await runAs(database, person.actor)(tagTree))
        .filter(
          (row) => row.path === "plan" || row.path.startsWith("plan/") || row.path === "merger",
        )
        .map((row) => [row.path, [row.docs, row.tasks]]),
    )

  test("the tags pane counts docs and tasks separately, nested tags included", async () => {
    expect(await counts(owner)).toEqual({
      merger: [1, 1],
      plan: [2, 2],
      "plan/open": [1, 0],
      "plan/secret": [1, 0],
    })
  })

  test("a viewer sees no count, tag, item or suggestion from what they cannot see", async () => {
    // `merger` and `plan/secret` exist only on hidden items: absent, like tags nobody uses.
    expect(await counts(member)).toEqual({ plan: [1, 1], "plan/open": [1, 0] })

    const items = await runAs(database, member.actor)(taggedItems({ path: "plan" }))
    expect(items.map((item) => [item.id, item.type, item.tags])).toEqual(
      expect.arrayContaining([
        [openTask, "task", ["plan"]],
        [openDoc, "doc", ["plan/open"]],
      ]),
    )
    expect(items).toHaveLength(2)
    expect(await runAs(database, member.actor)(taggedItems({ path: "merger" }))).toEqual([])
    expect(await runAs(database, member.actor)(taggedItems({ path: "nothing" }))).toEqual([])

    const suggested = await runAs(database, member.actor)(suggestTags({ q: "" }))
    expect(suggested).not.toContain("merger")
    expect(suggested).not.toContain("plan/secret")
    expect(await runAs(database, member.actor)(suggestTags({ q: "#Plan" }))).toEqual([
      "plan",
      "plan/open",
    ])
    expect(await runAs(database, owner.actor)(suggestTags({ q: "secret" }))).toEqual([
      "plan/secret",
    ])
  })

  test("tag: in search and the quick switcher finds only visible tagged items", async () => {
    const hits = await runAs(database, member.actor)(search({ q: "tag:plan" }))
    expect(hits.hits.map((hit) => hit.entityId).toSorted()).toEqual([openDoc, openTask].toSorted())
    const ownerHits = await runAs(database, owner.actor)(search({ q: "Acquisition tag:merger" }))
    expect(ownerHits.hits.map((hit) => hit.title)).toEqual(["Acquisition"])
    expect((await runAs(database, member.actor)(search({ q: "tag:merger" }))).hits).toEqual([])

    const switched = await runAs(database, member.actor)(switchDocs({ q: "tag:plan" }))
    expect(switched.map((hit) => hit.docId)).toEqual([openDoc])
    const narrowed = await runAs(database, owner.actor)(switchDocs({ q: "visible tag:plan/open" }))
    expect(narrowed.map((hit) => hit.docId)).toEqual([openDoc])
    expect(
      await runAs(database, owner.actor)(switchDocs({ q: "acquisition tag:plan/open" })),
    ).toEqual([])
  })
})
