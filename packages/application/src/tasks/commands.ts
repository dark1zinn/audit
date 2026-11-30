/**
 * Task, comment, relation, watch and saved-filter writes. Every write runs through
 * `Command.make`: authorize first, then the transaction records the trail, emits events, syncs
 * references and enqueues jobs.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import type { ColumnCategory } from "@audit/domain/projects/schema"
import {
  BoardId,
  ColumnId,
  CommentId,
  EntityId,
  LabelId,
  ProjectId,
  TaskId,
  UserId,
} from "@audit/domain/ids"
import type { ResourceAction } from "@audit/domain/permissions"
import { keyBetween, needsRebalance } from "@audit/domain/ordering"
import {
  BulkAssignInput,
  BulkDeleteInput,
  BulkLabelInput,
  BulkMoveInput,
  Comment,
  CreateCommentInput,
  CreateSavedFilterInput,
  CreateTaskInput,
  LinkInput,
  MoveTaskInput,
  SavedFilter,
  TaskCard,
  UpdateCommentInput,
  UpdateTaskInput,
} from "@audit/domain/tasks/schema"
import { Effect, Schema, type Types } from "effect"
import { type TaskPatch, TaskReads, TaskStore } from "./ports.ts"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { boundAnchor, cleanRichDoc } from "../rich-text.ts"
import { currentUser } from "../current-user.ts"
import { boardRow } from "../projects/board-read.ts"
import { assertWritable } from "../projects/read.ts"
import { boardRebalance } from "../projects/rebalance.ts"
import {
  checkVersion,
  createEntity,
  lockEntity,
  softDeleteEntity,
  softDeleteTree,
  touchEntity,
} from "../entities.ts"
import { syncReferences } from "../references.ts"
import { taskSearchText } from "../search/text.ts"
import { record, emit, diff } from "../trail.ts"
import { Jobs } from "../shared/jobs.ts"
import { taskRows, toCards } from "./cards.ts"
import { extractMentions } from "@audit/editor/mentions"
import type { JsonNode } from "@audit/editor/json"
import { setEntityTags, taskTagsAfter } from "../tags/tags.ts"
import { notify, notifyWatchers, plainText, watch } from "../notifications/notify.ts"
import { completedAtFor } from "./state.ts"

const invalid = (message: string, field?: string) =>
  new ValidationError({ message, ...(field === undefined ? {} : { field }) })

/** Mutable snapshot of a task row used by the write commands. */
interface TaskState {
  readonly id: TaskId
  readonly projectId: ProjectId
  readonly boardId: BoardId
  readonly columnId: ColumnId
  readonly columnCategory: ColumnCategory
  readonly position: string
  readonly title: string
  readonly parentId: EntityId | null
  readonly priority: string
  readonly completedAt: Date | null
  readonly version: number
  readonly key: string
}

/** Locks a live task (FOR UPDATE on its entity row) and loads its board state. */
const loadTaskState = (taskId: TaskId) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const lock = yield* lockEntity(taskId, "task")
    const row = yield* store.findBoardState(taskId)
    if (!row) return yield* new NotFound({ entity: "task", id: taskId })
    const state: TaskState = {
      id: taskId,
      projectId: lock.projectId as ProjectId,
      boardId: row.boardId,
      columnId: row.columnId,
      columnCategory: row.category,
      position: row.position,
      title: lock.title,
      parentId: lock.parentId,
      priority: row.priority,
      completedAt: row.completedAt,
      version: lock.version,
      key: `${row.projectKey}-${row.number}`,
    }
    return state
  })

const taskEvent = (
  kind: "created" | "updated" | "moved" | "deleted" | "restored",
  state: TaskState,
  version: number,
  actorId: UserId | null,
) =>
  emit({
    _tag: "TaskChanged",
    kind,
    entityId: state.id,
    projectId: state.projectId,
    actorId,
    version,
    boardId: state.boardId,
    columnId: state.columnId,
    columnCategory: state.columnCategory,
    position: state.position,
    title: state.title,
    priority: state.priority as "none",
    key: state.key,
  })

const taskCard = (taskId: TaskId) =>
  Effect.gen(function* () {
    const cards = yield* toCards(yield* taskRows({ id: taskId }))
    const card = cards[0]
    if (!card) return yield* new NotFound({ entity: "task", id: taskId })
    return card
  })

/** Fields of a task update the trail diffs; the description is only flagged, being large. */
const updatedFields = [
  "title",
  "priority",
  "parentId",
  "assignees",
  "labels",
  "tags",
  "startAt",
  "dueAt",
  "estimate",
] as const

/** The task as `updateTask` compares it before and after: its card and its description. */
const taskSnapshot = (taskId: TaskId) =>
  Effect.gen(function* () {
    const [card] = yield* toCards(yield* taskRows({ id: taskId }))
    if (!card) return yield* new NotFound({ entity: "task", id: taskId })
    const reads = yield* TaskReads
    return { card, description: yield* reads.findDescription(taskId) }
  })

/**
 * Rejects a parent the caller cannot see (`NotFound`, as for a missing one) or may not `action`
 * on, one that is not a task on the same board, or one that would create a cycle.
 */
const requireParent = (
  parentId: TaskId,
  boardId: BoardId,
  self: TaskId | null,
  action: "task.create" | "task.update",
) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const authz = yield* Authz
    yield* authz.requireOn(action, parentId)
    const parentBoard = yield* store.findLiveTaskBoard(parentId)
    if (parentBoard === undefined || parentBoard !== boardId) {
      return yield* invalid("Parent must be a task on this board", "parentId")
    }
    let current: EntityId | null = parentId
    for (let depth = 0; current !== null && current !== boardId && depth < 100; depth++) {
      if (current === self) return yield* invalid("A task cannot be its own ancestor", "parentId")
      current = yield* store.findEntityParent(current)
    }
  })

/**
 * A task's parent decides who can see it, so moving it needs editor on the parent it leaves (when
 * that is a task) and on where it lands: the new parent task, or the board for the top level.
 */
const requireReparent = (state: TaskState, parentId: TaskId | null) =>
  Effect.gen(function* () {
    const next = parentId ?? state.boardId
    if (next === state.parentId) return
    const authz = yield* Authz
    if (state.parentId !== null && state.parentId !== state.boardId) {
      yield* authz.requireOn("task.update", state.parentId)
    }
    if (parentId === null) {
      yield* authz.requireOn("task.create", state.boardId)
    } else {
      yield* requireParent(parentId, state.boardId, state.id, "task.update")
    }
  })

/**
 * Position for a task placed after `afterTaskId` (null: first; undefined: last) in a column. The
 * caller holds the column's lock (`TaskStore.lockColumn`), so no concurrent placement reads the
 * same neighbours.
 */
const placeInColumn = (
  columnId: ColumnId,
  afterTaskId: TaskId | null | undefined,
  movingId: TaskId | null,
) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const siblings = yield* store.listColumnPositions(columnId, movingId)
    if (afterTaskId === undefined) return keyBetween(siblings.at(-1)?.position ?? null, null)
    if (afterTaskId === null) return keyBetween(null, siblings[0]?.position ?? null)
    const index = siblings.findIndex((s) => s.id === afterTaskId)
    if (index < 0) {
      return yield* invalid("afterTaskId must be a live task in the target column", "afterTaskId")
    }
    // Siblings sharing the anchor's key (left by an older bug) cannot bound it: place after them.
    const after = siblings[index]!.position
    const next = siblings.slice(index + 1).find((s) => s.position !== after)
    return keyBetween(after, next?.position ?? null)
  })

/** Enqueues a board rebalance when a key grew too long. */
const rebalanceIfNeeded = (boardId: BoardId, position: string) =>
  Effect.gen(function* () {
    if (!needsRebalance(position)) return
    const jobs = yield* Jobs
    yield* jobs.enqueue(boardRebalance, { boardId }, { singletonKey: boardId })
  })

/** Column in `boardId`; fails when the column is missing or belongs to another board. */
const columnOnBoard = (columnId: ColumnId, boardId: BoardId) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const row = yield* store.findColumn(columnId)
    if (!row || row.boardId !== boardId) {
      return yield* invalid("Column must belong to this board", "columnId")
    }
    return row.category
  })

/** Assignees must be able to see the task. Adds and removes are deltas. */
const addAssignees = (task: TaskState, userIds: ReadonlyArray<UserId>, actor: UserId) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const authz = yield* Authz
    const known = new Set(yield* store.listAssignees(task.id))
    for (const userId of new Set(userIds)) {
      if (known.has(userId)) continue
      const role = yield* authz.roleOn(userId, task.id)
      if (role === null) return yield* invalid("Assignee cannot see this task", "assignees")
      yield* store.insertAssignee(task.id, userId)
      yield* watch(task.id, userId)
      if (userId !== actor) {
        yield* notify({
          userId,
          kind: "task_assigned",
          entityId: task.id,
          projectId: task.projectId,
          actorId: actor,
          payload: { taskKey: task.key, title: task.title },
          groupKey: `assigned:${task.id}`,
        })
      }
    }
  })

/** Removes those of `userIds` who are assigned; only they are told. */
const removeAssignees = (task: TaskState, userIds: ReadonlyArray<UserId>, actor: UserId) =>
  userIds.length === 0
    ? Effect.void
    : Effect.gen(function* () {
        const store = yield* TaskStore
        const assigned = new Set(yield* store.listAssignees(task.id))
        const removed = [...new Set(userIds)].filter((userId) => assigned.has(userId))
        if (removed.length === 0) return
        yield* store.deleteAssignees(task.id, removed)
        for (const userId of removed) {
          yield* notify({
            userId,
            kind: "task_unassigned",
            entityId: task.id,
            projectId: task.projectId,
            actorId: actor,
            payload: { taskKey: task.key, title: task.title },
            groupKey: `unassigned:${task.id}:${userId}`,
          })
        }
      })

/** Labels must belong to the task's project. */
const addLabels = (taskId: TaskId, projectId: ProjectId, labelIds: ReadonlyArray<LabelId>) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const unique = [...new Set(labelIds)]
    if (unique.length === 0) return
    const found = yield* store.listProjectLabelIds(projectId, unique)
    if (found.length !== unique.length) return yield* invalid("Unknown label", "labels")
    yield* store.insertLabels(taskId, unique)
  })

const removeLabels = (taskId: TaskId, labelIds: ReadonlyArray<LabelId>) =>
  labelIds.length === 0
    ? Effect.void
    : Effect.gen(function* () {
        const store = yield* TaskStore
        yield* store.deleteLabels(taskId, labelIds)
      })

/** Whether the actor may delete the task: as its creator (`task.delete_own`) or as a manager. */
const canDeleteTask = (taskId: TaskId) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const authz = yield* Authz
    const userId = actorUserId(yield* CurrentActor)
    const createdBy = yield* store.findCreator(taskId)
    if (userId !== null && createdBy === userId && (yield* authz.can("task.delete_own", taskId))) {
      return true
    }
    return yield* authz.can("task.delete", taskId)
  })

/** Authorize for delete: the creator may delete their own task with `task.delete_own`. */
const requireTaskDelete = (taskId: TaskId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    if (yield* canDeleteTask(taskId)) return
    yield* authz.requireOn("task.delete", taskId)
  })

/**
 * Soft-deletes a task with its subtasks, comments and attachments under one timestamp, emitting
 * one event per removed task. Every visible live subtask goes too, so the actor must be allowed to
 * delete each one. A subtask the actor cannot see is kept with everything below it: it moves to the
 * deleted task's parent (a task or the board's top level), so its existence does not leak.
 */
const softDeleteTask = (taskId: TaskId, actor: UserId) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const authz = yield* Authz
    const state = yield* loadTaskState(taskId)
    const states = [state]
    const hidden: TaskId[] = []
    let frontier: EntityId[] = [taskId]
    while (frontier.length > 0) {
      const next: EntityId[] = []
      for (const id of yield* store.listLiveChildTaskIds(frontier)) {
        const childId = id as TaskId
        if (!(yield* authz.can("task.read", childId))) {
          hidden.push(childId)
          continue
        }
        if (!(yield* canDeleteTask(childId))) {
          return yield* new Forbidden({
            action: "task.delete",
            message: "task.delete needs the manager role",
          })
        }
        states.push(yield* loadTaskState(childId))
        next.push(id)
      }
      frontier = next
    }
    for (const id of hidden) {
      const kept = yield* loadTaskState(id)
      const version = yield* touchEntity(id, { parentId: state.parentId })
      yield* record({
        action: "task.updated",
        entityId: id,
        entityType: "task",
        projectId: kept.projectId,
        // As on the task card: a top-level task has no parent.
        diff: {
          parentId: [
            kept.parentId === kept.boardId ? null : kept.parentId,
            state.parentId === state.boardId ? null : state.parentId,
          ],
        },
        details: { parentDeleted: true },
      })
      yield* taskEvent("updated", { ...kept, parentId: state.parentId }, version, actor)
    }
    yield* softDeleteTree(taskId, new Date())
    for (const current of states) {
      yield* record({
        action: "task.deleted",
        entityId: current.id,
        entityType: "task",
        projectId: current.projectId,
        details: { key: current.key },
      })
      yield* taskEvent("deleted", current, current.version + 1, actor)
    }
    return states.map((current) => current.id)
  })

/**
 * Makes `sourceId`'s `mention` references match the mentions in `body` (people, teams, tasks,
 * docs, messages, events, projects, each with its surrounding text) and notifies newly mentioned
 * people, who must be able to see the task.
 */
const syncMentions = (
  sourceId: EntityId,
  taskId: TaskId,
  body: unknown,
  actor: UserId,
  payload: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const state = yield* loadTaskState(taskId)
    const mentions = extractMentions(body)
    const added = yield* syncReferences(
      sourceId,
      "mention",
      mentions.map((m) => ({ targetId: m.id as EntityId, snippet: m.snippet })),
    )
    const people = new Set(mentions.filter((m) => m.type === "user").map((m) => m.id))
    for (const targetId of added) {
      if (targetId === actor || !people.has(targetId)) continue
      yield* notify({
        userId: targetId as UserId,
        kind: "mention",
        entityId: taskId,
        projectId: state.projectId,
        actorId: actor,
        payload: { taskKey: state.key, ...payload },
        groupKey: `mention:${taskId}`,
      })
    }
  })

const loadComment = (commentId: CommentId) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const comment = yield* store.findComment(commentId)
    if (!comment) return yield* new NotFound({ entity: "comment", id: commentId })
    return comment
  })

/** Author and target task of a live comment. */
const commentTarget = (commentId: CommentId) =>
  Effect.gen(function* () {
    const store = yield* TaskStore
    const target = yield* store.findLiveCommentTarget(commentId)
    if (!target) return yield* new NotFound({ entity: "comment", id: commentId })
    return target
  })

/**
 * Authorizes `action` on the comment's task. A task the caller cannot see answers the same
 * `NotFound` naming the comment as a missing comment does, so a hidden comment does not leak.
 */
const requireOnCommentTask = (action: ResourceAction, taskId: TaskId, commentId: CommentId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn(action, taskId)
  }).pipe(
    Effect.catchTag("NotFound", () =>
      Effect.fail(new NotFound({ entity: "comment", id: commentId })),
    ),
  )

// ---------------------------------------------------------------------------------------------
// Tasks

export const createTask = Command.make("task.create", {
  input: Schema.Struct({ boardId: BoardId, ...CreateTaskInput.fields }),
  output: TaskCard,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.create", input.boardId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.create")
      const board = yield* boardRow(input.boardId)
      yield* assertWritable(board.projectId)

      const project = yield* store.lockProjectTaskSeq(board.projectId)
      const number = (project?.taskSeq ?? 0) + 1
      yield* store.updateProjectTaskSeq(board.projectId, number)

      const columnId = input.columnId ?? (yield* store.findFirstColumnId(input.boardId))
      if (columnId === undefined) return yield* invalid("Board has no columns", "columnId")
      yield* store.lockColumn(columnId as ColumnId)
      const category = yield* columnOnBoard(columnId, input.boardId)
      if (input.parentId !== undefined && input.parentId !== null) {
        yield* requireParent(input.parentId, input.boardId, null, "task.create")
      }

      const position = yield* placeInColumn(columnId as ColumnId, undefined, null)
      const description = input.description
        ? yield* cleanRichDoc(input.description, "description", "doc")
        : input.description
      const key = `${project?.key ?? ""}-${number}`
      const id = (yield* createEntity({
        type: "task",
        title: input.title,
        searchText: taskSearchText(key, description),
        parentId: input.parentId ?? input.boardId,
        projectId: board.projectId,
      })) as TaskId
      yield* store.insertTask({
        id,
        boardId: input.boardId,
        columnId,
        projectId: board.projectId,
        number,
        position,
        priority: input.priority ?? "none",
        startAt: input.startAt ?? null,
        dueAt: input.dueAt ?? null,
        estimate: input.estimate ?? null,
        description: description ?? null,
        completedAt: completedAtFor(category, null, new Date()),
      })

      const state: TaskState = {
        id,
        projectId: board.projectId,
        boardId: input.boardId,
        columnId: columnId as ColumnId,
        columnCategory: category,
        position,
        title: input.title,
        parentId: input.parentId ?? input.boardId,
        priority: input.priority ?? "none",
        completedAt: completedAtFor(category, null, new Date()),
        version: 1,
        key: `${project?.key ?? ""}-${number}`,
      }
      yield* addAssignees(state, input.assignees ?? [], userId)
      yield* addLabels(id, board.projectId, input.labels ?? [])
      if (input.tags !== undefined || (description !== undefined && description !== null)) {
        const tagged = taskTagsAfter({
          current: [],
          before: null,
          description: (description ?? null) as JsonNode | null,
          field: input.tags,
        })
        yield* setEntityTags(id, board.projectId, tagged.tags)
      }
      yield* watch(id, userId)
      if (description !== undefined && description !== null) {
        yield* syncMentions(id, id, description, userId, {})
      }
      yield* record({
        action: "task.created",
        entityId: id,
        entityType: "task",
        projectId: board.projectId,
        details: { key: state.key },
      })
      const card = yield* taskCard(id)
      yield* taskEvent("created", state, card.version, userId)
      return card
    }),
})

export const updateTask = Command.make("task.update", {
  input: Schema.Struct({ taskId: TaskId, ...UpdateTaskInput.fields }),
  output: TaskCard,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.update", input.taskId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.update")
      if (input.parentId !== undefined) {
        // Reparents on one board run one at a time (board row lock, taken before the task's), so
        // the cycle walk in `requireParent` sees every committed parent and two concurrent moves
        // cannot close a loop.
        const boardId = yield* store.findLiveTaskBoard(input.taskId)
        if (boardId !== undefined) yield* lockEntity(boardId, "board")
      }
      const state = yield* loadTaskState(input.taskId)
      const lock = yield* lockEntity(input.taskId, "task")
      yield* checkVersion(lock, input.version, { task: input.taskId })
      yield* assertWritable(state.projectId)
      const before = yield* taskSnapshot(input.taskId)

      if (input.parentId !== undefined) {
        yield* requireReparent(state, input.parentId)
      }
      const cleaned = input.description
        ? yield* cleanRichDoc(input.description, "description", "doc")
        : input.description
      // The description's `#tags` and the tag field are one set; removing a tag in the field
      // turns its `#tag` in the description into text.
      const tagged =
        input.tags === undefined && cleaned === undefined
          ? undefined
          : taskTagsAfter({
              current: before.card.tags,
              before: before.description as JsonNode | null,
              description: cleaned as JsonNode | null | undefined,
              field: input.tags,
            })
      const description = (tagged === undefined ? cleaned : tagged.description) as typeof cleaned

      const patch: Types.Mutable<TaskPatch> = {}
      if (input.priority !== undefined) patch.priority = input.priority
      if (input.startAt !== undefined) patch.startAt = input.startAt
      if (input.estimate !== undefined) patch.estimate = input.estimate
      if (description !== undefined) patch.description = description
      if (input.dueAt !== undefined) {
        patch.dueAt = input.dueAt
        patch.dueNotifiedAt = null
        patch.overdueNotifiedAt = null
      }
      if (Object.keys(patch).length > 0) {
        yield* store.updateTask(input.taskId, patch)
      }
      if (description !== undefined) {
        yield* syncMentions(input.taskId, input.taskId, description, userId, {})
      }

      if (input.assignees !== undefined) {
        const current = yield* store.listAssignees(input.taskId)
        const next = new Set(input.assignees)
        yield* removeAssignees(
          state,
          current.filter((id) => !next.has(id)),
          userId,
        )
        yield* addAssignees(
          state,
          input.assignees.filter((id) => !current.includes(id)),
          userId,
        )
      }
      if (input.labels !== undefined) {
        const current = yield* store.listLabels(input.taskId)
        const next = new Set(input.labels)
        yield* removeLabels(
          input.taskId,
          current.filter((id) => !next.has(id)),
        )
        yield* addLabels(
          input.taskId,
          state.projectId,
          input.labels.filter((id) => !current.includes(id)),
        )
      }
      if (tagged !== undefined) yield* setEntityTags(input.taskId, state.projectId, tagged.tags)

      const nextTitle = input.title ?? state.title
      const version = yield* touchEntity(input.taskId, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.parentId !== undefined ? { parentId: input.parentId ?? state.boardId } : {}),
        ...(description !== undefined
          ? { searchText: taskSearchText(state.key, description) }
          : {}),
      })
      const after = yield* taskSnapshot(input.taskId)
      const descriptionChanged =
        JSON.stringify(before.description) !== JSON.stringify(after.description)
      yield* record({
        action: "task.updated",
        entityId: input.taskId,
        entityType: "task",
        projectId: state.projectId,
        diff: diff(before.card, after.card, updatedFields),
        ...(descriptionChanged ? { details: { descriptionChanged: true } } : {}),
      })
      yield* taskEvent(
        "updated",
        { ...state, title: nextTitle, priority: input.priority ?? state.priority },
        version,
        userId,
      )
      if (input.title !== undefined || input.dueAt !== undefined) {
        yield* notifyWatchers({
          entityId: input.taskId,
          projectId: state.projectId,
          actorId: userId,
          kind: "task_changed",
          payload: { taskKey: state.key, title: nextTitle },
          groupKey: `task_changed:${input.taskId}`,
        })
      }
      return yield* taskCard(input.taskId)
    }),
})

export const moveTask = Command.make("task.move", {
  input: Schema.Struct({ taskId: TaskId, ...MoveTaskInput.fields }),
  output: TaskCard,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.move", input.taskId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.move")
      // The target column is locked before the task, so placements into it run one at a time.
      yield* store.lockColumn(input.columnId)
      const state = yield* loadTaskState(input.taskId)
      const lock = yield* lockEntity(input.taskId, "task")
      yield* checkVersion(lock, input.version, { task: input.taskId })
      yield* assertWritable(state.projectId)

      const category = yield* columnOnBoard(input.columnId, state.boardId)
      const position = yield* placeInColumn(input.columnId, input.afterTaskId, input.taskId)
      const completedAt = completedAtFor(category, state.completedAt, new Date())
      yield* store.updateTask(input.taskId, { columnId: input.columnId, position, completedAt })
      const version = yield* touchEntity(input.taskId)
      yield* record({
        action: "task.moved",
        entityId: input.taskId,
        entityType: "task",
        projectId: state.projectId,
        details: { from: state.columnId, to: input.columnId },
      })
      const next = { ...state, columnId: input.columnId, columnCategory: category, position }
      yield* taskEvent("moved", next, version, userId)
      yield* rebalanceIfNeeded(state.boardId, position)
      return yield* taskCard(input.taskId)
    }),
})

export const deleteTask = Command.make("task.delete", {
  input: Schema.Struct({ taskId: TaskId, version: Schema.optionalKey(Schema.Number) }),
  output: Schema.Void,
  authorize: (input) => requireTaskDelete(input.taskId),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("task.delete")
      const state = yield* loadTaskState(input.taskId)
      const lock = yield* lockEntity(input.taskId, "task")
      yield* checkVersion(lock, input.version, { task: input.taskId })
      yield* assertWritable(state.projectId)
      yield* softDeleteTask(input.taskId, userId)
    }),
})

export const bulkMoveTasks = Command.make("task.bulk_move", {
  input: BulkMoveInput,
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      for (const id of input.taskIds) yield* authz.requireOn("task.move", id)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("task.bulk_move")
      const store = yield* TaskStore
      yield* store.lockColumn(input.columnId)
      for (const taskId of input.taskIds) {
        const state = yield* loadTaskState(taskId)
        yield* assertWritable(state.projectId)
        const category = yield* columnOnBoard(input.columnId, state.boardId)
        const position = yield* placeInColumn(input.columnId, undefined, taskId)
        const completedAt = completedAtFor(category, state.completedAt, new Date())
        yield* store.updateTask(taskId, { columnId: input.columnId, position, completedAt })
        const version = yield* touchEntity(taskId)
        yield* record({
          action: "task.moved",
          entityId: taskId,
          entityType: "task",
          projectId: state.projectId,
          details: { from: state.columnId, to: input.columnId },
        })
        yield* taskEvent(
          "moved",
          { ...state, columnId: input.columnId, columnCategory: category, position },
          version,
          userId,
        )
        yield* rebalanceIfNeeded(state.boardId, position)
      }
    }),
})

export const bulkAssignTasks = Command.make("task.bulk_assign", {
  input: BulkAssignInput,
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      for (const id of input.taskIds) yield* authz.requireOn("task.update", id)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.bulk_assign")
      for (const taskId of input.taskIds) {
        const state = yield* loadTaskState(taskId)
        yield* assertWritable(state.projectId)
        const before = (yield* store.listAssignees(taskId)).toSorted()
        yield* addAssignees(state, input.add, userId)
        yield* removeAssignees(state, input.remove, userId)
        const after = (yield* store.listAssignees(taskId)).toSorted()
        const version = yield* touchEntity(taskId)
        yield* record({
          action: "task.assignees_changed",
          entityId: taskId,
          entityType: "task",
          projectId: state.projectId,
          diff: diff({ assignees: before }, { assignees: after }, ["assignees"]),
        })
        yield* taskEvent("updated", state, version, userId)
      }
    }),
})

export const bulkLabelTasks = Command.make("task.bulk_label", {
  input: BulkLabelInput,
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      for (const id of input.taskIds) yield* authz.requireOn("task.update", id)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.bulk_label")
      for (const taskId of input.taskIds) {
        const state = yield* loadTaskState(taskId)
        yield* assertWritable(state.projectId)
        const before = (yield* store.listLabels(taskId)).toSorted()
        yield* addLabels(taskId, state.projectId, input.add)
        yield* removeLabels(taskId, input.remove)
        const after = (yield* store.listLabels(taskId)).toSorted()
        const version = yield* touchEntity(taskId)
        yield* record({
          action: "task.labels_changed",
          entityId: taskId,
          entityType: "task",
          projectId: state.projectId,
          diff: diff({ labels: before }, { labels: after }, ["labels"]),
        })
        yield* taskEvent("updated", state, version, userId)
      }
    }),
})

export const bulkDeleteTasks = Command.make("task.bulk_delete", {
  input: BulkDeleteInput,
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      for (const id of input.taskIds) yield* requireTaskDelete(id)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("task.bulk_delete")
      // A listed subtask of a listed parent goes with the parent; it is not looked up again.
      const deleted = new Set<TaskId>()
      for (const taskId of input.taskIds) {
        if (deleted.has(taskId)) continue
        const state = yield* loadTaskState(taskId)
        yield* assertWritable(state.projectId)
        for (const id of yield* softDeleteTask(taskId, userId)) deleted.add(id)
      }
    }),
})

export const linkTask = Command.make("task.link", {
  input: Schema.Struct({ taskId: TaskId, ...LinkInput.fields }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.update", input.taskId)
      yield* authz.requireOn("task.read", input.targetId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.link")
      const state = yield* loadTaskState(input.taskId)
      yield* assertWritable(state.projectId)
      if (input.targetId === input.taskId)
        return yield* invalid("A task cannot link to itself", "targetId")
      if ((yield* store.findLiveTaskBoard(input.targetId)) === undefined) {
        return yield* invalid("Tasks link only to other tasks", "targetId")
      }
      yield* store.insertRelation({
        sourceId: input.taskId,
        targetId: input.targetId,
        kind: input.kind,
        createdBy: userId,
      })
      const version = yield* touchEntity(input.taskId)
      yield* record({
        action: "task.linked",
        entityId: input.taskId,
        entityType: "task",
        projectId: state.projectId,
        details: { targetId: input.targetId, kind: input.kind },
      })
      yield* taskEvent("updated", state, version, userId)
    }),
})

export const unlinkTask = Command.make("task.unlink", {
  input: Schema.Struct({ taskId: TaskId, ...LinkInput.fields }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.update", input.taskId)
      // Like linking: a relation to a task the caller cannot see is not theirs to remove.
      yield* authz.requireOn("task.read", input.targetId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.unlink")
      const state = yield* loadTaskState(input.taskId)
      yield* assertWritable(state.projectId)
      yield* store.deleteRelation(input.taskId, input.targetId, input.kind)
      const version = yield* touchEntity(input.taskId)
      yield* record({
        action: "task.unlinked",
        entityId: input.taskId,
        entityType: "task",
        projectId: state.projectId,
        details: { targetId: input.targetId, kind: input.kind },
      })
      yield* taskEvent("updated", state, version, userId)
    }),
})

export const watchTaskCommand = Command.make("task.watch", {
  input: Schema.Struct({ taskId: TaskId }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.read", input.taskId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("task.watch")
      yield* watch(input.taskId, userId)
    }),
})

export const unwatchTask = Command.make("task.unwatch", {
  input: Schema.Struct({ taskId: TaskId }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.read", input.taskId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("task.unwatch")
      yield* store.deleteWatcher(input.taskId, userId)
    }),
})

// ---------------------------------------------------------------------------------------------
// Comments

export const createComment = Command.make("comment.create", {
  input: Schema.Struct({ taskId: TaskId, ...CreateCommentInput.fields }),
  output: Comment,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("task.comment", input.taskId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("comment.create")
      const state = yield* loadTaskState(input.taskId)
      yield* assertWritable(state.projectId)
      if (input.parentCommentId !== undefined && input.parentCommentId !== null) {
        const onTask = yield* store.commentOnTask(input.parentCommentId, input.taskId)
        if (!onTask) return yield* invalid("Parent comment must be on this task", "parentCommentId")
      }
      const body = yield* cleanRichDoc(input.body, "body", "message")
      const id = (yield* createEntity({
        type: "comment",
        title: "",
        searchText: plainText(body),
        parentId: input.taskId,
        projectId: state.projectId,
      })) as CommentId
      yield* store.insertComment({
        id,
        targetId: input.taskId,
        authorId: userId,
        anchor: input.anchor ? yield* boundAnchor(input.anchor, "anchor") : null,
        body,
        bodyText: plainText(body),
        parentCommentId: input.parentCommentId ?? null,
      })
      yield* watch(input.taskId, userId)
      yield* notifyWatchers({
        entityId: input.taskId,
        projectId: state.projectId,
        actorId: userId,
        kind: "comment_added",
        payload: { taskKey: state.key, title: state.title },
        groupKey: `comment:${input.taskId}`,
      })
      yield* syncMentions(id, input.taskId, body, userId, { commentId: id })
      yield* record({
        action: "comment.created",
        entityId: id,
        entityType: "comment",
        projectId: state.projectId,
        details: { taskKey: state.key },
      })
      yield* emit({
        _tag: "CommentChanged",
        kind: "created",
        entityId: id,
        projectId: state.projectId,
        actorId: userId,
        version: 1,
        taskId: input.taskId,
      })
      return yield* loadComment(id)
    }),
})

export const updateComment = Command.make("comment.update", {
  input: Schema.Struct({ commentId: CommentId, ...UpdateCommentInput.fields }),
  output: Comment,
  authorize: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("comment.update")
      const target = yield* commentTarget(input.commentId)
      yield* requireOnCommentTask("task.read", target.taskId, input.commentId)
      if (target.authorId !== userId) {
        return yield* new Forbidden({
          action: "comment.update",
          message: "Only the author can edit this comment",
        })
      }
      yield* requireOnCommentTask("task.comment", target.taskId, input.commentId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("comment.update")
      const target = yield* commentTarget(input.commentId)
      const state = yield* loadTaskState(target.taskId)
      const lock = yield* lockEntity(input.commentId, "comment")
      yield* checkVersion(lock, input.version, { comment: input.commentId })
      yield* assertWritable(state.projectId)
      const body =
        input.body === undefined ? undefined : yield* cleanRichDoc(input.body, "body", "message")
      if (body !== undefined) {
        yield* store.updateComment(input.commentId, {
          body,
          bodyText: plainText(body),
          editedAt: new Date(),
        })
        yield* syncMentions(input.commentId, target.taskId, body, userId, {
          commentId: input.commentId,
        })
      }
      if (input.resolved !== undefined) {
        yield* store.updateComment(input.commentId, {
          resolvedAt: input.resolved ? new Date() : null,
        })
      }
      const version = yield* touchEntity(
        input.commentId,
        body !== undefined ? { searchText: plainText(body) } : {},
      )
      yield* record({
        action: "comment.updated",
        entityId: input.commentId,
        entityType: "comment",
        projectId: state.projectId,
        details: {
          taskKey: state.key,
          ...(body === undefined ? {} : { edited: true }),
          ...(input.resolved === undefined ? {} : { resolved: input.resolved }),
        },
      })
      yield* emit({
        _tag: "CommentChanged",
        kind: "updated",
        entityId: input.commentId,
        projectId: state.projectId,
        actorId: userId,
        version,
        taskId: target.taskId,
      })
      return yield* loadComment(input.commentId)
    }),
})

export const deleteComment = Command.make("comment.delete", {
  input: Schema.Struct({ commentId: CommentId }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("comment.delete")
      const target = yield* commentTarget(input.commentId)
      yield* requireOnCommentTask(
        target.authorId === userId ? "task.comment" : "task.delete",
        target.taskId,
        input.commentId,
      )
    }),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("comment.delete")
      const target = yield* commentTarget(input.commentId)
      const state = yield* loadTaskState(target.taskId)
      yield* assertWritable(state.projectId)
      yield* softDeleteEntity(input.commentId)
      yield* record({
        action: "comment.deleted",
        entityId: input.commentId,
        entityType: "comment",
        projectId: state.projectId,
        details: { taskKey: state.key },
      })
      yield* emit({
        _tag: "CommentChanged",
        kind: "deleted",
        entityId: input.commentId,
        projectId: state.projectId,
        actorId: userId,
        version: 0,
        taskId: target.taskId,
      })
    }),
})

// ---------------------------------------------------------------------------------------------
// Saved filters and notifications

export const createSavedFilter = Command.make("saved_filter.create", {
  input: Schema.Struct({
    projectId: Schema.optionalKey(ProjectId),
    ...CreateSavedFilterInput.fields,
  }),
  output: SavedFilter,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      if (input.projectId !== undefined) yield* authz.requireOn("project.read", input.projectId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("saved_filter.create")
      const row = yield* store.insertSavedFilter({
        userId,
        projectId: input.projectId ?? null,
        name: input.name,
        filter: input.filter,
      })
      return {
        id: row.id,
        projectId: row.projectId,
        name: row.name,
        filter: row.filter as typeof input.filter,
      }
    }),
})

export const deleteSavedFilter = Command.make("saved_filter.delete", {
  input: Schema.Struct({ filterId: EntityId }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      const userId = yield* currentUser("saved_filter.delete")
      const owner = yield* store.findSavedFilterOwner(input.filterId)
      if (owner === undefined || owner !== userId) {
        return yield* new NotFound({ entity: "saved_filter", id: input.filterId })
      }
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* TaskStore
      yield* store.deleteSavedFilter(input.filterId)
    }),
})
