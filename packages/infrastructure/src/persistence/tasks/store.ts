/**
 * Task, assignee, label, relation, comment, watcher and saved-filter writes, and the reads the task
 * commands and reminders need, over Postgres.
 */
import { TaskStore } from "@audit/application/tasks/ports"
import {
  boardColumns,
  comments,
  entities,
  labels,
  projects,
  references,
  savedFilters,
  taskAssignees,
  taskLabels,
  tasks,
  watchers,
} from "@audit/db/schema"
import type {
  BoardId,
  ColumnId,
  EntityId,
  LabelId,
  ProjectId,
  TaskId,
  UserId,
} from "@audit/domain/ids"
import type { ColumnCategory } from "@audit/domain/projects/schema"
import { and, asc, eq, gt, inArray, isNull, lte, ne, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"
import { commentColumns, toComment } from "./comments.ts"

const DAY_MS = 24 * 60 * 60 * 1000

export const TaskStoreLive = Layer.effect(
  TaskStore,
  Effect.gen(function* () {
    const db = yield* Db

    const listAssignees = (taskId: TaskId) =>
      db
        .select({ userId: taskAssignees.userId })
        .from(taskAssignees)
        .where(eq(taskAssignees.taskId, taskId))
        .pipe(
          Effect.map((rows) => rows.map((row) => row.userId as UserId)),
          Effect.orDie,
        )

    return TaskStore.of({
      findBoardState: (taskId) =>
        db
          .select({
            boardId: tasks.boardId,
            columnId: tasks.columnId,
            number: tasks.number,
            position: tasks.position,
            priority: tasks.priority,
            completedAt: tasks.completedAt,
            category: boardColumns.category,
            projectKey: projects.key,
          })
          .from(tasks)
          .innerJoin(boardColumns, eq(boardColumns.id, tasks.columnId))
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(eq(tasks.id, taskId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : {
                    ...row,
                    boardId: row.boardId as BoardId,
                    columnId: row.columnId as ColumnId,
                    category: row.category as ColumnCategory,
                  },
            ),
            Effect.orDie,
          ),

      listLiveChildTaskIds: (parentIds) =>
        db
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              inArray(entities.parentId, [...parentIds]),
              eq(entities.type, "task"),
              isNull(entities.deletedAt),
            ),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as EntityId)),
            Effect.orDie,
          ),

      findLiveTaskBoard: (taskId) =>
        db
          .select({ boardId: tasks.boardId })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(and(eq(tasks.id, taskId), isNull(entities.deletedAt)))
          .pipe(
            Effect.map(([row]) => row?.boardId as BoardId | undefined),
            Effect.orDie,
          ),

      findEntityParent: (entityId) =>
        db
          .select({ parentId: entities.parentId })
          .from(entities)
          .where(eq(entities.id, entityId))
          .pipe(
            Effect.map((rows) => (rows[0]?.parentId ?? null) as EntityId | null),
            Effect.orDie,
          ),

      listColumnPositions: (columnId, excludeId) =>
        db
          .select({ id: tasks.id, position: tasks.position })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(
            and(
              eq(tasks.columnId, columnId),
              excludeId === null ? undefined : ne(tasks.id, excludeId),
              isNull(entities.deletedAt),
            ),
          )
          .orderBy(asc(sql`${tasks.position} collate "C"`))
          .pipe(
            Effect.map((rows) => rows.map((row) => ({ ...row, id: row.id as TaskId }))),
            Effect.orDie,
          ),

      findColumn: (columnId) =>
        db
          .select({ category: boardColumns.category, boardId: boardColumns.boardId })
          .from(boardColumns)
          .where(eq(boardColumns.id, columnId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { category: row.category as ColumnCategory, boardId: row.boardId as BoardId },
            ),
            Effect.orDie,
          ),

      lockColumn: (columnId) =>
        db
          .select({ id: boardColumns.id })
          .from(boardColumns)
          .where(eq(boardColumns.id, columnId))
          .for("update")
          .pipe(Effect.asVoid, Effect.orDie),

      findFirstColumnId: (boardId) =>
        db
          .select({ id: boardColumns.id })
          .from(boardColumns)
          .where(eq(boardColumns.boardId, boardId))
          .orderBy(asc(sql`${boardColumns.position} collate "C"`))
          .limit(1)
          .pipe(
            Effect.map(([row]) => row?.id as ColumnId | undefined),
            Effect.orDie,
          ),

      lockProjectTaskSeq: (projectId) =>
        Effect.gen(function* () {
          // The new task's entity row references the project's, which takes this lock anyway;
          // taking it before the project row keeps the order `project.update` uses.
          yield* db
            .select({ id: entities.id })
            .from(entities)
            .where(eq(entities.id, projectId))
            .for("key share")
          const [row] = yield* db
            .select({ key: projects.key, taskSeq: projects.taskSeq })
            .from(projects)
            .where(eq(projects.id, projectId))
            .for("update")
          return row
        }).pipe(Effect.orDie),

      updateProjectTaskSeq: (projectId, taskSeq) =>
        db
          .update(projects)
          .set({ taskSeq })
          .where(eq(projects.id, projectId))
          .pipe(Effect.asVoid, Effect.orDie),

      insertTask: (task) => db.insert(tasks).values(task).pipe(Effect.asVoid, Effect.orDie),

      updateTask: (taskId, patch) =>
        db.update(tasks).set(patch).where(eq(tasks.id, taskId)).pipe(Effect.asVoid, Effect.orDie),

      listAssignees,

      insertAssignee: (taskId, userId) =>
        db
          .insert(taskAssignees)
          .values({ taskId, userId })
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      deleteAssignees: (taskId, userIds) =>
        db
          .delete(taskAssignees)
          .where(and(eq(taskAssignees.taskId, taskId), inArray(taskAssignees.userId, [...userIds])))
          .pipe(Effect.asVoid, Effect.orDie),

      listLabels: (taskId) =>
        db
          .select({ labelId: taskLabels.labelId })
          .from(taskLabels)
          .where(eq(taskLabels.taskId, taskId))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.labelId as LabelId)),
            Effect.orDie,
          ),

      listProjectLabelIds: (projectId, labelIds) =>
        db
          .select({ id: labels.id })
          .from(labels)
          .where(and(eq(labels.projectId, projectId), inArray(labels.id, [...labelIds])))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as LabelId)),
            Effect.orDie,
          ),

      insertLabels: (taskId, labelIds) =>
        db
          .insert(taskLabels)
          .values(labelIds.map((labelId) => ({ taskId, labelId })))
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      deleteLabels: (taskId, labelIds) =>
        db
          .delete(taskLabels)
          .where(and(eq(taskLabels.taskId, taskId), inArray(taskLabels.labelId, [...labelIds])))
          .pipe(Effect.asVoid, Effect.orDie),

      findCreator: (entityId) =>
        db
          .select({ createdBy: entities.createdBy })
          .from(entities)
          .where(eq(entities.id, entityId))
          .pipe(
            Effect.map(([row]) => (row?.createdBy ?? null) as UserId | null),
            Effect.orDie,
          ),

      insertRelation: (relation) =>
        db
          .insert(references)
          .values(relation)
          .onConflictDoNothing()
          .pipe(Effect.asVoid, Effect.orDie),

      deleteRelation: (sourceId, targetId, kind) =>
        db
          .delete(references)
          .where(
            and(
              eq(references.sourceId, sourceId),
              eq(references.targetId, targetId),
              eq(references.kind, kind),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),

      deleteWatcher: (entityId, userId) =>
        db
          .delete(watchers)
          .where(and(eq(watchers.entityId, entityId), eq(watchers.userId, userId)))
          .pipe(Effect.asVoid, Effect.orDie),

      findComment: (commentId) =>
        db
          .select(commentColumns)
          .from(comments)
          .innerJoin(entities, eq(entities.id, comments.id))
          .where(eq(comments.id, commentId))
          .pipe(
            Effect.map(([row]) => (row === undefined ? undefined : toComment(row))),
            Effect.orDie,
          ),

      findLiveCommentTarget: (commentId) =>
        db
          .select({ taskId: comments.targetId, authorId: comments.authorId })
          .from(comments)
          .innerJoin(entities, eq(entities.id, comments.id))
          .where(and(eq(comments.id, commentId), isNull(entities.deletedAt)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { taskId: row.taskId as TaskId, authorId: row.authorId as UserId },
            ),
            Effect.orDie,
          ),

      commentOnTask: (commentId, taskId) =>
        db
          .select({ id: comments.id })
          .from(comments)
          .where(and(eq(comments.id, commentId), eq(comments.targetId, taskId)))
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),

      insertComment: (comment) =>
        db.insert(comments).values(comment).pipe(Effect.asVoid, Effect.orDie),

      updateComment: (commentId, patch) =>
        db
          .update(comments)
          .set(patch)
          .where(eq(comments.id, commentId))
          .pipe(Effect.asVoid, Effect.orDie),

      insertSavedFilter: (filter) =>
        db
          .insert(savedFilters)
          .values(filter)
          .returning({
            id: savedFilters.id,
            projectId: savedFilters.projectId,
            name: savedFilters.name,
            filter: savedFilters.filter,
          })
          .pipe(
            Effect.map(([row]) => ({
              ...row!,
              id: row!.id as EntityId,
              projectId: (row!.projectId as ProjectId | null) ?? null,
            })),
            Effect.orDie,
          ),

      findSavedFilterOwner: (filterId) =>
        db
          .select({ userId: savedFilters.userId })
          .from(savedFilters)
          .where(eq(savedFilters.id, filterId))
          .pipe(
            Effect.map(([row]) => row?.userId as UserId | undefined),
            Effect.orDie,
          ),

      deleteSavedFilter: (filterId) =>
        db
          .delete(savedFilters)
          .where(eq(savedFilters.id, filterId))
          .pipe(Effect.asVoid, Effect.orDie),

      listDueTasks: (kind, now) => {
        const window =
          kind === "due_soon"
            ? and(
                gt(tasks.dueAt, now),
                lte(tasks.dueAt, new Date(now.getTime() + DAY_MS)),
                isNull(tasks.dueNotifiedAt),
              )
            : and(lte(tasks.dueAt, now), isNull(tasks.overdueNotifiedAt))
        return db
          .select({
            id: tasks.id,
            projectId: tasks.projectId,
            title: entities.title,
            number: tasks.number,
            projectKey: projects.key,
            dueAt: tasks.dueAt,
          })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(and(isNull(entities.deletedAt), isNull(tasks.completedAt), window))
          .pipe(
            Effect.map((rows) =>
              rows.flatMap((row) =>
                row.dueAt === null
                  ? []
                  : [
                      {
                        id: row.id as TaskId,
                        projectId: row.projectId as ProjectId,
                        title: row.title,
                        key: `${row.projectKey}-${row.number}`,
                        dueAt: row.dueAt,
                      },
                    ],
              ),
            ),
            Effect.orDie,
          )
      },

      markReminded: (taskId, kind, at) =>
        db
          .update(tasks)
          .set(kind === "due_soon" ? { dueNotifiedAt: at } : { overdueNotifiedAt: at })
          .where(eq(tasks.id, taskId))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
