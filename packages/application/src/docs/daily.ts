/**
 * Daily notes: one doc per day per person, created from the daily template in the person's
 * "Daily notes" folder. Personal notes and their folder are restricted docs granted only to their
 * owner and marked personal, so workspace admins reach them only through `adminReadDoc` (recorded).
 * A project can also keep a shared daily note, visible with the project's access.
 */
import {
  DailyNoteSetting,
  DocNode,
  OpenDailyNoteInput,
  WORKSPACE_SPACE_ID,
} from "@audit/domain/docs/schema"
import type { DocChanged } from "@audit/domain/events"
import { Forbidden } from "@audit/domain/errors"
import { DocId, type EntityId, ProjectId, type UserId } from "@audit/domain/ids"
import { newBlockId } from "@audit/editor/extensions"
import type { JsonNode } from "@audit/editor/json"
import { jsonToText } from "@audit/editor/text"
import { applyTemplateVars, clockVars } from "@audit/editor/template-vars"
import { DAILY_NOTE } from "@audit/editor/templates"
import { jsonToState } from "@audit/editor/ydoc"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { Authz } from "../authz.ts"
import { currentUser } from "../current-user.ts"
import { createEntity, lockEntity } from "../entities.ts"
import { assertWritable } from "../projects/read.ts"
import { diff, emit, record } from "../trail.ts"
import { type DailyScope, type DocRow, DocsReads, DocsStore } from "./ports.ts"
import { syncDocLinks } from "./links.ts"
import { loadDoc, positionAmong, toNode } from "./read.ts"

const FOLDER_TITLE = "Daily notes"

type DocChangeKind = (typeof DocChanged.Type)["kind"]

const announce = (doc: DocRow, userId: UserId, kind: DocChangeKind) =>
  emit({
    _tag: "DocChanged",
    kind,
    docId: doc.id,
    entityId: doc.id,
    projectId: doc.projectId,
    actorId: userId,
    version: doc.version,
  })

/**
 * Creates a doc of the daily scope under `parentId`. Personal docs are restricted and granted to
 * their owner only (manager), so nobody else, admins included, inherits a role on them.
 */
const createDailyDoc = (args: {
  readonly scope: DailyScope
  readonly parentId: EntityId
  readonly parentDocId: DocId | null
  readonly title: string
  readonly userId: UserId
  readonly date: string | null
  readonly content: Record<string, unknown> | null
}) =>
  Effect.gen(function* () {
    const store = yield* DocsStore
    const projectId = args.scope.projectId ?? null
    const personal = args.scope.ownerId !== undefined
    const text = args.content === null ? "" : jsonToText(args.content)
    const id = yield* createEntity<DocId>({
      type: "doc",
      title: args.title,
      searchText: text,
      parentId: args.parentId,
      projectId,
      restricted: personal,
    })
    yield* store.insertDoc({
      id,
      parentDocId: args.parentDocId,
      projectId,
      position: yield* positionAmong(args.parentId, undefined),
      ownerUserId: args.userId,
      personalOwnerId: personal ? args.userId : null,
      dailyDate: args.date,
      dailyFolder: args.date === null,
      ...(args.content === null
        ? {}
        : {
            ydoc: jsonToState(args.content),
            content: args.content,
            contentText: text,
            lastEditedBy: args.userId,
            lastEditedAt: new Date(),
          }),
    })
    if (personal) {
      yield* store.insertAccess({
        docId: id,
        principal: { principalType: "user", principalId: args.userId, principalRole: null },
        role: "manager",
        grantedBy: args.userId,
      })
    }
    // Content stored here bypasses the editor save, so its links, anchors and tags sync here.
    if (args.content !== null) yield* syncDocLinks(id, args.content as JsonNode)
    return yield* loadDoc(id)
  })

/** The template with an id on every heading, so a new note's sections are link targets at once. */
const withHeadingIds = (node: JsonNode): JsonNode => ({
  ...node,
  ...(node.type === "heading" && typeof node.attrs?.id !== "string"
    ? { attrs: { ...node.attrs, id: newBlockId() } }
    : {}),
  ...(node.content === undefined ? {} : { content: node.content.map(withHeadingIds) }),
})

/** Creates the daily note of `date` (see `openDailyNote`, which callers use). */
export const createDailyNote = Command.make("doc.daily.create", {
  input: OpenDailyNoteInput,
  output: DocNode,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("doc.create", input.projectId ?? WORKSPACE_SPACE_ID)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const reads = yield* DocsReads
      const userId = yield* currentUser("doc.daily.create")
      const projectId = input.projectId
      const scope: DailyScope = projectId === undefined ? { ownerId: userId } : { projectId }
      if (projectId === undefined) {
        // One open per person at a time, so two tabs never create the same day twice.
        yield* lockEntity(userId as EntityId, "user")
      } else {
        yield* lockEntity(projectId, "project")
        yield* assertWritable(projectId)
        if (!(yield* reads.projectDailyNotes(projectId))) {
          return yield* new Forbidden({
            action: "doc.daily.create",
            message: "This project does not keep a shared daily note",
          })
        }
      }
      // Created meanwhile by another request of the same person or project.
      const existing = yield* reads.findDailyNote(scope, input.date)
      if (existing !== undefined) {
        yield* record({
          action: "doc.daily.open",
          entityId: existing.id,
          entityType: "doc",
          projectId: existing.projectId,
          details: { date: input.date },
        })
        return toNode(existing)
      }

      const parentId: EntityId = projectId ?? WORKSPACE_SPACE_ID
      let folder = yield* reads.findDailyFolder(scope)
      if (folder === undefined) {
        folder = yield* createDailyDoc({
          scope,
          parentId,
          parentDocId: null,
          title: FOLDER_TITLE,
          userId,
          date: null,
          content: null,
        })
        yield* record({
          action: "doc.daily.folder",
          entityId: folder.id,
          entityType: "doc",
          projectId: folder.projectId,
        })
        yield* announce(folder, userId, "created")
      }

      const timezone = yield* reads.findTimezone(userId)
      const content = withHeadingIds(
        applyTemplateVars(DAILY_NOTE, {
          title: input.date,
          date: input.date,
          time: clockVars(new Date(), timezone).time,
        }),
      ) as Record<string, unknown>
      const note = yield* createDailyDoc({
        scope,
        parentId: folder.id,
        parentDocId: folder.id,
        title: input.date,
        userId,
        date: input.date,
        content,
      })
      yield* record({
        action: "doc.daily.create",
        entityId: note.id,
        entityType: "doc",
        projectId: note.projectId,
        details: { date: input.date, shared: projectId !== undefined },
      })
      yield* announce(note, userId, "created")
      return toNode(note)
    }),
})

/**
 * The daily note of `date`: an existing one is returned as is (a read), a missing one is created
 * from the daily template (a recorded command).
 */
export const openDailyNote = (input: OpenDailyNoteInput) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const reads = yield* DocsReads
    yield* authz.requireOn("doc.create", input.projectId ?? WORKSPACE_SPACE_ID)
    const userId = yield* currentUser("doc.daily.open")
    const scope: DailyScope =
      input.projectId === undefined ? { ownerId: userId } : { projectId: input.projectId }
    const existing = yield* reads.findDailyNote(scope, input.date)
    if (existing !== undefined) return toNode(existing)
    return yield* createDailyNote.execute(input)
  })

/** Whether a project keeps a shared daily note; readable by anyone who sees the project. */
export const projectDailyNoteSetting = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("project.read", projectId)
    const reads = yield* DocsReads
    return { enabled: yield* reads.projectDailyNotes(projectId) } satisfies DailyNoteSetting
  })

export const setProjectDailyNotes = Command.make("project.daily_notes", {
  input: Schema.Struct({ projectId: ProjectId, ...DailyNoteSetting.fields }),
  output: DailyNoteSetting,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("project.settings", input.projectId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* DocsStore
      const reads = yield* DocsReads
      yield* currentUser("project.daily_notes")
      yield* lockEntity(input.projectId, "project")
      yield* assertWritable(input.projectId)
      const before = yield* reads.projectDailyNotes(input.projectId)
      if (before !== input.enabled) {
        yield* store.setProjectDailyNotes(input.projectId, input.enabled)
        yield* record({
          action: "project.daily_notes",
          entityId: input.projectId,
          entityType: "project",
          projectId: input.projectId,
          diff: diff({ dailyNotes: before }, { dailyNotes: input.enabled }, ["dailyNotes"]),
        })
      }
      return { enabled: input.enabled }
    }),
})
