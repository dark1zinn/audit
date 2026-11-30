/**
 * What each tool does, as typed calls. Reads use the same queries the UI uses. Writes build the
 * command input and a preview; `proposals` stores them.
 */
import { CurrentActor } from "@audit/domain/actor"
import { NotFound, ValidationError } from "@audit/domain/errors"
import type {
  CalendarId,
  ChannelId,
  ColumnId,
  CommentId,
  ProjectId,
  TaskId,
  UserId,
} from "@audit/domain/ids"
import { BoardId, DocId, EntityId } from "@audit/domain/ids"
import type { EntityType } from "@audit/domain/entity"
import type { RelationKind, RichDoc } from "@audit/domain/tasks/schema"
import { Effect, Schema } from "effect"
import { createEvent } from "../calendar/commands.ts"
import { listEvents as listEventsQuery } from "../calendar/queries.ts"
import { applyDocEdit, createDoc } from "../docs/commands.ts"
import { contentFingerprint } from "../docs/content.ts"
import { getDoc } from "../docs/queries.ts"
import { loadDoc } from "../docs/read.ts"
import { postMessage } from "../chat/commands.ts"
import { getMe } from "../identity/queries.ts"
import { retrieveContext } from "./retrieval.ts"
import { linkUnlinkedMention } from "../graph/unlinked.ts"
import type { UnlinkedMention } from "@audit/domain/graph/schema"
import { applyUpkeepEdit, blockFingerprint, locateQuote, replaceFirst } from "./block-edit.ts"
import type { JsonNode } from "@audit/editor/json"
import { createTask, linkTask, moveTask, updateTask } from "../tasks/commands.ts"
import { myTasks as myTasksQuery, taskDetail } from "../tasks/queries.ts"
import { Authz } from "../authz.ts"
import { AiReads, type EntityLabel } from "./ports.ts"
import type { ProposalDraft, ProposalPreview } from "./proposals.ts"
import { writtenMarkdown } from "./links.ts"
import { jsonToMarkdown } from "@audit/editor/markdown"
import { jsonToText } from "@audit/editor/text"

// ---- read tools ----

export const searchWorkspace = (input: { readonly query: string }) =>
  retrieveContext(input.query, {}, { limit: 10 })

export const myTasks = () => myTasksQuery()

export const getTask = (input: { readonly taskId: TaskId }) => taskDetail(input.taskId)

export const getDocById = (input: { readonly docId: DocId }) => getDoc(input.docId)

export const listEvents = (input: { readonly from: string; readonly to: string }) =>
  listEventsQuery({ from: input.from, to: input.to })

export const whoami = () => getMe

// ---- write tools ----

/** Encodes a typed command input as JSON, the form proposals are stored in. */
const encode = <I, IE>(schema: Schema.Codec<I, IE>, value: I) =>
  Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value).pipe(
    Effect.mapError((error) => new ValidationError({ message: String(error) })),
  )

interface RequestSpec<I, IE> {
  readonly command: string
  readonly schema: Schema.Codec<I, IE>
  readonly input: I
  readonly preview: ProposalPreview
  readonly target: string
}

const request = <I, IE>(spec: RequestSpec<I, IE>) =>
  encode(spec.schema, spec.input).pipe(
    Effect.map((input): ProposalDraft => ({
      command: spec.command,
      input,
      preview: spec.preview,
      target: spec.target,
    })),
  )

const parseDate = (value: string, field: string) => {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? Effect.fail(new ValidationError({ message: `${field} is not an ISO 8601 date`, field }))
    : Effect.succeed(date)
}

// Previews name every target as the user sees it (task key and title, column, channel, people),
// resolved here under the user's visibility, so an approval card shows what the change hits.
// Targets the user cannot see are unknown, like missing ones.

/** A live entity of `type` the caller can see, with its label; otherwise `Unknown <what>`. */
const visibleEntity = (
  entityId: string,
  type: EntityType,
  what: string,
  field: string,
): Effect.Effect<EntityLabel, ValidationError, AiReads | CurrentActor> =>
  Effect.gen(function* () {
    const reads = yield* AiReads
    const label = yield* reads.findEntityLabel(yield* CurrentActor, EntityId.make(entityId))
    if (label?.type !== type)
      return yield* new ValidationError({ message: `Unknown ${what}`, field })
    return label
  })

/** `KEY-12 Title` for a task the caller can see, with the project it sits in. */
const visibleTask = (taskId: TaskId, field: string) =>
  visibleEntity(taskId, "task", "task", field).pipe(
    Effect.map((label) => ({
      name: `${label.taskKey ?? ""} ${label.title}`.trim(),
      projectId: label.projectId,
    })),
  )

const taskName = (taskId: TaskId, field: string) =>
  visibleTask(taskId, field).pipe(Effect.map((task) => task.name))

/**
 * Where links written into something outside a doc tree resolve from: docs at the top of its
 * project come first, then the rest of the project, then the workspace.
 */
const placementIn = (projectId: ProjectId | null, fallback: string) => ({
  parentId: EntityId.make(projectId ?? fallback),
  projectId,
})

/** A description the model wrote in Markdown, links resolved for the person it acts for. */
const writtenDescription = (markdown: string, projectId: ProjectId | null, fallback: string) =>
  writtenMarkdown(markdown, "description", "doc", placementIn(projectId, fallback)).pipe(
    Effect.map((json): RichDoc => json as RichDoc),
  )

/** A visible column with its board, named `Board / Column`. */
const visibleColumn = (columnId: ColumnId) =>
  Effect.gen(function* () {
    const reads = yield* AiReads
    const column = yield* reads.findColumn(yield* CurrentActor, columnId)
    if (column === undefined) {
      return yield* new ValidationError({ message: "Unknown column", field: "columnId" })
    }
    return {
      boardId: column.boardId,
      projectId: column.projectId,
      name: `${column.boardTitle} / ${column.name}`,
    }
  })

export const createTaskRequest = (input: {
  readonly columnId: ColumnId
  readonly title: string
  readonly description?: string
}) =>
  Effect.gen(function* () {
    const column = yield* visibleColumn(input.columnId)
    return yield* request({
      command: "task.create",
      schema: createTask.input,
      input: {
        boardId: BoardId.make(column.boardId),
        columnId: input.columnId,
        title: input.title,
        ...(input.description === undefined
          ? {}
          : {
              description: yield* writtenDescription(
                input.description,
                column.projectId,
                column.boardId,
              ),
            }),
      },
      preview: {
        summary: `Create task "${input.title}"`,
        fields: [
          { label: "Column", value: column.name },
          { label: "Title", value: input.title },
        ],
      },
      target: input.columnId,
    })
  })

export const updateTaskRequest = (input: {
  readonly taskId: TaskId
  readonly title?: string
  readonly description?: string
}) =>
  Effect.gen(function* () {
    const task = yield* visibleTask(input.taskId, "taskId")
    return yield* request({
      command: "task.update",
      schema: updateTask.input,
      input: {
        taskId: input.taskId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.description === undefined
          ? {}
          : {
              description: yield* writtenDescription(
                input.description,
                task.projectId,
                input.taskId,
              ),
            }),
      },
      preview: {
        summary: `Update task ${task.name}`,
        fields: [
          { label: "Task", value: task.name },
          ...(input.title === undefined ? [] : [{ label: "Title", value: input.title }]),
          ...(input.description === undefined
            ? []
            : [{ label: "Description", value: input.description }]),
        ],
      },
      target: input.taskId,
    })
  })

export const moveTaskRequest = (input: { readonly taskId: TaskId; readonly columnId: ColumnId }) =>
  Effect.gen(function* () {
    const task = yield* taskName(input.taskId, "taskId")
    const column = yield* visibleColumn(input.columnId)
    return yield* request({
      command: "task.move",
      schema: moveTask.input,
      input: { taskId: input.taskId, columnId: input.columnId, afterTaskId: null },
      preview: {
        summary: `Move task ${task} to ${column.name}`,
        fields: [
          { label: "Task", value: task },
          { label: "Column", value: column.name },
        ],
      },
      target: input.taskId,
    })
  })

export const assignTaskRequest = (input: {
  readonly taskId: TaskId
  readonly assignees: ReadonlyArray<UserId>
}) =>
  Effect.gen(function* () {
    const task = yield* taskName(input.taskId, "taskId")
    const reads = yield* AiReads
    const members = yield* reads.listMemberNames(input.assignees)
    const names = input.assignees.map((id) => members.find((member) => member.id === id)?.name)
    if (names.some((name) => name === undefined)) {
      return yield* new ValidationError({ message: "Unknown person", field: "assignees" })
    }
    return yield* request({
      command: "task.update",
      schema: updateTask.input,
      input: { taskId: input.taskId, assignees: [...input.assignees] },
      preview: {
        summary: `Assign task ${task}`,
        fields: [
          { label: "Task", value: task },
          { label: "Assignees", value: names.length === 0 ? "Nobody" : names.join(", ") },
        ],
      },
      target: input.taskId,
    })
  })

export const linkTaskRequest = (input: {
  readonly taskId: TaskId
  readonly targetId: TaskId
  readonly kind: RelationKind
}) =>
  Effect.gen(function* () {
    const task = yield* taskName(input.taskId, "taskId")
    const related = yield* taskName(input.targetId, "targetId")
    return yield* request({
      command: "task.link",
      schema: linkTask.input,
      input: { taskId: input.taskId, targetId: input.targetId, kind: input.kind },
      preview: {
        summary: `Link tasks (${input.kind})`,
        fields: [
          { label: "Task", value: task },
          { label: "Kind", value: input.kind },
          { label: "Related task", value: related },
        ],
      },
      target: input.taskId,
    })
  })

export const createDocRequest = (input: { readonly parentId: string; readonly title: string }) =>
  Effect.gen(function* () {
    const reads = yield* AiReads
    const parent = yield* reads.findEntityLabel(yield* CurrentActor, EntityId.make(input.parentId))
    if (parent === undefined) {
      return yield* new ValidationError({ message: "Unknown parent", field: "parentId" })
    }
    return yield* request({
      command: "doc.create",
      schema: createDoc.input,
      input: { parentId: EntityId.make(input.parentId), title: input.title },
      preview: {
        summary: `Create document "${input.title}"`,
        fields: [
          { label: "Parent", value: parent.title },
          { label: "Title", value: input.title },
        ],
      },
      target: input.parentId,
    })
  })

export const docEditRequest = (input: { readonly docId: string; readonly markdown: string }) =>
  Effect.gen(function* () {
    const docId = DocId.make(input.docId)
    const notFound = new NotFound({ entity: "doc", id: docId })
    const authz = yield* Authz
    // Missing, deleted and invisible docs all answer the same NotFound.
    yield* authz
      .requireOn("doc.read", docId)
      .pipe(Effect.catchTag("NotFound", () => Effect.fail(notFound)))
    const reads = yield* AiReads
    const doc = yield* reads.findDocForEdit(yield* CurrentActor, docId)
    if (doc === undefined) return yield* notFound
    const placement = yield* loadDoc(docId)
    // Parsed with the import's limits: Markdown over the doc size cap is refused unparsed. Links
    // resolve like an import into this doc, among what the person can see.
    const after = yield* writtenMarkdown(input.markdown, "markdown", "doc", placement)
    return yield* request({
      command: "doc.edit.apply",
      schema: applyDocEdit.input,
      // Lossless Markdown carries the resolved link targets to approval, which checks them again
      // for the approver. The base fingerprint makes approval refuse the edit once the doc has
      // changed since.
      input: {
        docId,
        markdown: jsonToMarkdown(after, { mode: "lossless" }),
        baseContentHash: contentFingerprint(doc.content),
      },
      preview: {
        summary: `Replace the content of "${doc.title}"`,
        fields: [{ label: "Document", value: doc.title }],
        diff: { before: doc.text, after: jsonToText(after) },
      },
      target: input.docId,
    })
  })

/**
 * Turning `mention`, an unlinked mention of the doc `target` that the caller may link (from
 * `unlinkedMentions`), into a wikilink; approval runs the same command as the graph panel's Link.
 */
export const linkMentionRequest = (
  target: { readonly id: DocId; readonly title: string },
  mention: UnlinkedMention,
) =>
  request({
    command: "doc.mention.link",
    schema: linkUnlinkedMention.input,
    input: { docId: target.id, sourceId: mention.sourceId },
    preview: {
      summary: `Link "${target.title}" in "${mention.sourceTitle}"`,
      fields: [
        { label: "Document", value: mention.sourceTitle },
        { label: "Links to", value: target.title },
        { label: "Text", value: mention.snippet },
      ],
    },
    target: mention.sourceId,
  })

/**
 * A doc-upkeep finding as an edit of the one block holding its quote, pinned to that block's
 * current content so approval lands on exactly that paragraph. Null when the quote is not in a
 * block with an id.
 */
export const upkeepEditRequest = (
  doc: { readonly id: DocId; readonly title: string },
  content: JsonNode,
  finding: {
    readonly quote: string
    readonly replacement: string
    readonly reason: string
    /** The suggestion comment the finding was posted as. */
    readonly commentId: CommentId | null
  },
) => {
  const located = locateQuote(content, finding.quote)
  const after =
    located === null ? null : replaceFirst(located.block, finding.quote, finding.replacement)
  if (located === null || after === null) return Effect.succeed(null)
  return request({
    command: "doc.upkeep.apply",
    schema: applyUpkeepEdit.input,
    input: {
      docId: doc.id,
      blockId: located.blockId,
      blockHash: blockFingerprint(located.block),
      quote: finding.quote,
      replacement: finding.replacement,
      ...(finding.commentId === null ? {} : { commentId: finding.commentId }),
    },
    preview: {
      summary: `Update a paragraph of "${doc.title}"`,
      fields: [
        { label: "Document", value: doc.title },
        { label: "Reason", value: finding.reason },
      ],
      diff: { before: jsonToText(located.block), after: jsonToText(after) },
    },
    target: doc.id,
  })
}

export const createEventRequest = (input: {
  readonly calendarId: CalendarId
  readonly title: string
  readonly startsAt: string
  readonly endsAt: string
}) =>
  Effect.gen(function* () {
    const startsAt = yield* parseDate(input.startsAt, "startsAt")
    const endsAt = yield* parseDate(input.endsAt, "endsAt")
    const calendar = yield* visibleEntity(input.calendarId, "calendar", "calendar", "calendarId")
    return yield* request({
      command: "event.create",
      schema: createEvent.input,
      input: {
        calendarId: input.calendarId,
        title: input.title,
        startsAt,
        endsAt,
        allDay: false,
        timezone: "UTC",
        rrule: null,
        location: "",
        description: null,
        attendees: [],
        reminders: [],
      },
      preview: {
        summary: `Create event "${input.title}"`,
        fields: [
          { label: "Calendar", value: calendar.title },
          { label: "Title", value: input.title },
          { label: "Starts", value: startsAt.toISOString() },
          { label: "Ends", value: endsAt.toISOString() },
        ],
      },
      target: input.calendarId,
    })
  })

export const draftMessageRequest = (input: {
  readonly channelId: ChannelId
  readonly text: string
}) =>
  Effect.gen(function* () {
    const channel = yield* visibleEntity(input.channelId, "channel", "channel", "channelId")
    const name =
      channel.dmMembers.length > 0
        ? `Direct message: ${channel.dmMembers.join(", ")}`
        : `#${channel.title}`
    const body = yield* writtenMarkdown(
      input.text,
      "text",
      "message",
      placementIn(channel.projectId, input.channelId),
    )
    return yield* request({
      command: "message.post",
      schema: postMessage.input,
      input: { channelId: input.channelId, body: body as RichDoc },
      preview: {
        summary: `Post message in ${name}`,
        fields: [
          { label: "Channel", value: name },
          { label: "Message", value: input.text },
        ],
      },
      target: input.channelId,
    })
  })
