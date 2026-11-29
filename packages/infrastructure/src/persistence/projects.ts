/**
 * Postgres adapters of the projects context: projects, access grants, boards, columns and labels.
 */
import type {
  BoardId,
  ColumnId,
  EntityId,
  LabelId,
  ProjectId,
  TaskId,
  UserId,
} from "@audit/domain/ids"
import type { ResourceRole } from "@audit/domain/roles"
import {
  type AccessGrant,
  type ColumnRecord,
  type PrincipalMatch,
  ProjectReads,
  ProjectStore,
} from "@audit/application/projects/ports"
import {
  accessEntries,
  boardColumns,
  boards,
  entities,
  files,
  labels,
  projects,
  tasks,
  teamMembers,
  teams,
  userProfiles,
} from "@audit/db/schema"
import { and, asc, eq, inArray, isNotNull, isNull, not, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { rolesOnEntities } from "./access.ts"
import { visibilityCondition } from "./authz.ts"
import { uniqueViolation } from "./errors.ts"
import { fileOrphaned } from "./files.ts"

const matchesPrincipal = (principal: PrincipalMatch) =>
  principal.principalType === "role"
    ? and(
        eq(accessEntries.principalType, "role"),
        eq(accessEntries.principalRole, principal.principalRole!),
      )
    : and(
        eq(accessEntries.principalType, principal.principalType),
        eq(accessEntries.principalId, principal.principalId!),
      )

export const ProjectReadsLive = Layer.effect(
  ProjectReads,
  Effect.gen(function* () {
    const db = yield* Db
    return ProjectReads.of({
      listProjects: (projectIds) =>
        db
          .select({
            id: projects.id,
            key: projects.key,
            name: projects.name,
            leadUserId: projects.leadUserId,
            visibility: projects.visibility,
            memberRole: projects.memberRole,
            status: projects.status,
            taskSeq: projects.taskSeq,
            version: entities.version,
            updatedAt: entities.updatedAt,
            deletedAt: entities.deletedAt,
          })
          .from(projects)
          .innerJoin(entities, eq(entities.id, projects.id))
          .where(inArray(projects.id, [...projectIds]))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                ...row,
                id: row.id as ProjectId,
                leadUserId: row.leadUserId as UserId | null,
              })),
            ),
            Effect.orDie,
          ),
      listRolesOn: (userId, entityIds) =>
        db
          .execute<{ entity_id: string; role: ResourceRole }>(rolesOnEntities([userId], entityIds))
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({ entityId: row.entity_id as EntityId, role: row.role })),
            ),
            Effect.orDie,
          ),
      listDefaultBoardIds: (viewer, projectIds) =>
        db
          .selectDistinctOn([boards.projectId], { projectId: boards.projectId, id: boards.id })
          .from(boards)
          .innerJoin(entities, eq(entities.id, boards.id))
          .where(
            and(
              inArray(boards.projectId, [...projectIds]),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${boards.id}`),
            ),
          )
          .orderBy(boards.projectId, sql`${boards.position} collate "C"`)
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                projectId: row.projectId as ProjectId,
                boardId: row.id as BoardId,
              })),
            ),
            Effect.orDie,
          ),
      countTasks: (viewer, projectId) =>
        db
          .select({
            taskCount: sql<number>`count(*)::int`,
            openTaskCount: sql<number>`count(*) filter (where ${tasks.completedAt} is null)::int`,
          })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(
            and(
              eq(tasks.projectId, projectId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${tasks.id}`),
            ),
          )
          .pipe(
            Effect.map(([counts]) => ({
              taskCount: counts?.taskCount ?? 0,
              openTaskCount: counts?.openTaskCount ?? 0,
            })),
            Effect.orDie,
          ),
      listBoards: (boardIds) =>
        db
          .select({
            id: boards.id,
            projectId: boards.projectId,
            name: boards.name,
            position: boards.position,
            restricted: entities.restricted,
            version: entities.version,
            deletedAt: entities.deletedAt,
          })
          .from(boards)
          .innerJoin(entities, eq(entities.id, boards.id))
          .where(inArray(boards.id, [...boardIds]))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                ...row,
                id: row.id as BoardId,
                projectId: row.projectId as ProjectId,
              })),
            ),
            Effect.orDie,
          ),
      listColumnsOf: (boardIds) =>
        db
          .select({
            id: boardColumns.id,
            boardId: boardColumns.boardId,
            name: boardColumns.name,
            category: boardColumns.category,
            position: boardColumns.position,
            wipLimit: boardColumns.wipLimit,
          })
          .from(boardColumns)
          .where(inArray(boardColumns.boardId, [...boardIds]))
          .orderBy(asc(boardColumns.boardId), asc(sql`${boardColumns.position} collate "C"`))
          .pipe(
            Effect.map((rows) =>
              rows.map((row): ColumnRecord => ({
                ...row,
                id: row.id as ColumnId,
                boardId: row.boardId as BoardId,
              })),
            ),
            Effect.orDie,
          ),
      countTasksByColumn: (viewer, boardIds) =>
        db
          .select({ columnId: tasks.columnId, count: sql<number>`count(*)::int` })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(
            and(
              inArray(tasks.boardId, [...boardIds]),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${tasks.id}`),
            ),
          )
          .groupBy(tasks.columnId)
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ columnId: row.columnId as ColumnId, count: row.count })),
            ),
            Effect.orDie,
          ),
      listVisibleProjectIds: (viewer) =>
        db
          .select({ id: projects.id })
          .from(projects)
          .innerJoin(entities, eq(entities.id, projects.id))
          .where(and(isNull(entities.deletedAt), visibilityCondition(viewer, sql`${projects.id}`)))
          .orderBy(asc(projects.key))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as ProjectId)),
            Effect.orDie,
          ),
      listProjectIds: () =>
        db
          .select({ id: projects.id })
          .from(projects)
          .orderBy(asc(projects.key))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as ProjectId)),
            Effect.orDie,
          ),
      listBoardIds: (viewer, projectId) =>
        db
          .select({ id: boards.id })
          .from(boards)
          .innerJoin(entities, eq(entities.id, boards.id))
          .where(
            and(
              eq(boards.projectId, projectId),
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${boards.id}`),
            ),
          )
          .orderBy(asc(sql`${boards.position} collate "C"`))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as BoardId)),
            Effect.orDie,
          ),
      listLabels: (projectId) =>
        db
          .select({
            id: labels.id,
            projectId: labels.projectId,
            name: labels.name,
            color: labels.color,
          })
          .from(labels)
          .where(eq(labels.projectId, projectId))
          .orderBy(asc(labels.name))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                id: row.id as LabelId,
                projectId: row.projectId as ProjectId,
                name: row.name,
                color: row.color,
              })),
            ),
            Effect.orDie,
          ),
      listAccessGrants: (resourceId) =>
        db
          .select({
            resourceId: accessEntries.resourceId,
            principalType: accessEntries.principalType,
            principalId: accessEntries.principalId,
            principalRole: accessEntries.principalRole,
            role: accessEntries.role,
          })
          .from(accessEntries)
          .where(eq(accessEntries.resourceId, resourceId))
          .pipe(
            Effect.map((rows) =>
              rows.map((row): AccessGrant => ({ ...row, resourceId: row.resourceId as EntityId })),
            ),
            Effect.orDie,
          ),
      listPrincipalNames: (userIds, teamIds) =>
        Effect.gen(function* () {
          const users = userIds.length
            ? yield* db
                .select({ id: userProfiles.userId, name: userProfiles.displayName })
                .from(userProfiles)
                .where(inArray(userProfiles.userId, [...userIds] as Array<UserId>))
            : []
          const teamRows = teamIds.length
            ? yield* db
                .select({ id: teams.id, name: teams.name })
                .from(teams)
                .where(inArray(teams.id, [...teamIds]))
            : []
          return {
            users: new Map<string, string>(users.map((row) => [row.id, row.name])),
            teams: new Map<string, string>(teamRows.map((row) => [row.id, row.name])),
          }
        }).pipe(Effect.orDie),
    })
  }),
)

export const ProjectStoreLive = Layer.effect(
  ProjectStore,
  Effect.gen(function* () {
    const db = yield* Db
    const columnRecord = (columnId: ColumnId, lock: boolean) => {
      const query = db
        .select({
          id: boardColumns.id,
          boardId: boardColumns.boardId,
          name: boardColumns.name,
          category: boardColumns.category,
          position: boardColumns.position,
          wipLimit: boardColumns.wipLimit,
        })
        .from(boardColumns)
        .where(eq(boardColumns.id, columnId))
      return (lock ? query.for("update") : query).pipe(
        Effect.map(([row]) =>
          row === undefined
            ? undefined
            : { ...row, id: row.id as ColumnId, boardId: row.boardId as BoardId },
        ),
        Effect.orDie,
      )
    }
    return ProjectStore.of({
      insertProject: (project) =>
        db
          .insert(projects)
          .values({ ...project, status: "active", taskSeq: 0 })
          .pipe(Effect.asVoid, Effect.catch(uniqueViolation)),
      updateProject: (projectId, changes) =>
        db
          .update(projects)
          .set(changes)
          .where(eq(projects.id, projectId))
          .pipe(Effect.asVoid, Effect.orDie),
      updateProjectStatus: (projectId, status) =>
        db
          .update(projects)
          .set({ status })
          .where(eq(projects.id, projectId))
          .pipe(Effect.asVoid, Effect.orDie),
      updateProjectVisibility: (projectId, visibility) =>
        db
          .update(projects)
          .set({ visibility })
          .where(eq(projects.id, projectId))
          .pipe(Effect.asVoid, Effect.orDie),
      softDeleteProjectEntities: (projectId, at) =>
        db
          .update(entities)
          .set({ deletedAt: at, updatedAt: at, version: sql`${entities.version} + 1` })
          .where(and(eq(entities.projectId, projectId), sql`${entities.deletedAt} is null`))
          .pipe(Effect.asVoid, Effect.orDie),
      restoreProjectEntities: (projectId, deletedAt) =>
        Effect.gen(function* () {
          yield* db
            .update(entities)
            .set({ deletedAt: null, updatedAt: new Date(), version: sql`${entities.version} + 1` })
            .where(and(eq(entities.projectId, projectId), eq(entities.deletedAt, deletedAt)))
          // Files the orphan job marked while the project was deleted become downloadable again.
          yield* db
            .update(files)
            .set({ unreferencedAt: null })
            .where(
              and(
                isNotNull(files.unreferencedAt),
                sql`${files.id} in (select id from entities where project_id = ${projectId})`,
                not(fileOrphaned),
              ),
            )
        }).pipe(Effect.orDie),
      insertProjectTeam: (team) =>
        db
          .insert(teams)
          .values({ ...team, kind: "project" })
          .pipe(Effect.asVoid, Effect.catch(uniqueViolation)),
      insertTeamLead: (teamId, userId) =>
        db
          .insert(teamMembers)
          .values({ teamId, userId, role: "lead" })
          .pipe(Effect.asVoid, Effect.orDie),
      insertAccessGrants: (grants) =>
        grants.length === 0
          ? Effect.void
          : db
              .insert(accessEntries)
              .values(
                grants.map((grant) => ({
                  resourceId: grant.resourceId,
                  principalType: grant.principalType,
                  principalId: grant.principalId,
                  principalRole: grant.principalRole,
                  role: grant.role,
                  ...(grant.grantedBy === undefined ? {} : { grantedBy: grant.grantedBy }),
                })),
              )
              .pipe(Effect.asVoid, Effect.orDie),
      deleteAccessGrant: (resourceId, principal) =>
        db
          .delete(accessEntries)
          .where(and(eq(accessEntries.resourceId, resourceId), matchesPrincipal(principal)))
          .pipe(Effect.asVoid, Effect.orDie),
      deleteRoleGrants: (projectId) =>
        db
          .delete(accessEntries)
          .where(
            and(eq(accessEntries.resourceId, projectId), eq(accessEntries.principalType, "role")),
          )
          .pipe(Effect.asVoid, Effect.orDie),
      findLiveTeamScope: (teamId) =>
        db
          .select({ kind: teams.kind, projectId: teams.projectId })
          .from(teams)
          .innerJoin(entities, eq(entities.id, teams.id))
          .where(and(eq(teams.id, teamId), isNull(entities.deletedAt)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { kind: row.kind, projectId: row.projectId as ProjectId | null },
            ),
            Effect.orDie,
          ),
      findLastBoardPosition: (projectId) =>
        db
          .select({ position: boards.position })
          .from(boards)
          .where(eq(boards.projectId, projectId))
          .orderBy(sql`${boards.position} collate "C" desc`)
          .limit(1)
          .pipe(
            Effect.map(([last]) => last?.position),
            Effect.orDie,
          ),
      insertBoard: (board) => db.insert(boards).values(board).pipe(Effect.asVoid, Effect.orDie),
      updateBoardName: (boardId, name) =>
        db
          .update(boards)
          .set({ name })
          .where(eq(boards.id, boardId))
          .pipe(Effect.asVoid, Effect.orDie),
      listAllBoardIds: () =>
        db
          .select({ id: boards.id })
          .from(boards)
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as BoardId)),
            Effect.orDie,
          ),
      lockBoardPositions: (boardId) =>
        Effect.gen(function* () {
          const [board] = yield* db
            .select({ projectId: boards.projectId })
            .from(boards)
            .where(eq(boards.id, boardId))
          if (board === undefined) return undefined
          yield* db
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, board.projectId))
            .for("update")
          yield* db
            .select({ id: entities.id })
            .from(entities)
            .where(eq(entities.id, boardId))
            .for("update")
          yield* db
            .select({ id: boardColumns.id })
            .from(boardColumns)
            .where(eq(boardColumns.boardId, boardId))
            .orderBy(asc(boardColumns.id))
            .for("update")
          yield* db
            .select({ id: entities.id })
            .from(entities)
            .innerJoin(tasks, eq(tasks.id, entities.id))
            .where(and(eq(tasks.boardId, boardId), isNull(entities.deletedAt)))
            .orderBy(asc(entities.id))
            .for("update", { of: entities })
          return board.projectId as ProjectId
        }).pipe(Effect.orDie),
      listColumnPositions: (boardId) =>
        db
          .select({ id: boardColumns.id, position: boardColumns.position })
          .from(boardColumns)
          .where(eq(boardColumns.boardId, boardId))
          .orderBy(asc(sql`${boardColumns.position} collate "C"`))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ id: row.id as ColumnId, position: row.position })),
            ),
            Effect.orDie,
          ),
      findColumn: (columnId) => columnRecord(columnId, false),
      lockColumn: (columnId) => columnRecord(columnId, true),
      insertColumns: (columns) =>
        db
          .insert(boardColumns)
          .values([...columns])
          .pipe(Effect.asVoid, Effect.orDie),
      insertColumn: (column) =>
        db
          .insert(boardColumns)
          .values(column)
          .returning({ id: boardColumns.id })
          .pipe(
            Effect.map(([row]) => row!.id as ColumnId),
            Effect.orDie,
          ),
      updateColumn: (columnId, changes) =>
        db
          .update(boardColumns)
          .set(changes)
          .where(eq(boardColumns.id, columnId))
          .pipe(Effect.asVoid, Effect.orDie),
      setColumnTasksCompletedAt: (columnId, completedAt) =>
        db
          .update(tasks)
          .set({
            completedAt:
              completedAt === null
                ? null
                : sql`coalesce(${tasks.completedAt}, ${completedAt.toISOString()}::timestamptz)`,
          })
          .where(eq(tasks.columnId, columnId))
          .pipe(Effect.asVoid, Effect.orDie),
      updateColumnPosition: (columnId, position) =>
        db
          .update(boardColumns)
          .set({ position })
          .where(eq(boardColumns.id, columnId))
          .pipe(Effect.asVoid, Effect.orDie),
      rewriteColumnPositions: (boardId, columns) =>
        Effect.gen(function* () {
          if (columns.length === 0) return
          // Ordering keys use digits and letters only, so `~<id>` is unique and never a real key.
          yield* db
            .update(boardColumns)
            .set({ position: sql`'~' || ${boardColumns.id}::text` })
            .where(
              and(
                eq(boardColumns.boardId, boardId),
                inArray(
                  boardColumns.id,
                  columns.map((column) => column.id),
                ),
              ),
            )
          for (const column of columns) {
            yield* db
              .update(boardColumns)
              .set({ position: column.position })
              .where(and(eq(boardColumns.id, column.id), eq(boardColumns.boardId, boardId)))
          }
        }).pipe(Effect.orDie),
      deleteColumn: (columnId) =>
        db
          .delete(boardColumns)
          .where(eq(boardColumns.id, columnId))
          .pipe(Effect.asVoid, Effect.orDie),
      moveColumnTaskRows: (from, to) =>
        db
          .update(tasks)
          .set({ columnId: to })
          .where(eq(tasks.columnId, from))
          .pipe(Effect.asVoid, Effect.orDie),
      purgeDeletedColumnTasks: (columnId) =>
        Effect.gen(function* () {
          const tree = sql`
            with recursive links(parent, child) as (
              select parent_id, id from entities where parent_id is not null
              union all select target_id, id from comments
              union all select parent_comment_id, id from comments where parent_comment_id is not null
            ),
            tree(id) as (
              select t.id from tasks t join entities e on e.id = t.id
              where t.column_id = ${columnId} and e.deleted_at is not null
              union
              select links.child from tree
              join links on links.parent = tree.id
              join entities c on c.id = links.child and c.deleted_at is not null
            )`
          yield* db.execute(sql`${tree}
            update entities set parent_id = null
            where type = 'file' and id in (select id from tree)`)
          const gone = yield* db.execute<{ type: string; count: number }>(sql`${tree},
            gone as (
              delete from entities using tree
              where entities.id = tree.id and entities.type <> 'file'
              returning entities.type
            )
            select type, count(*)::int as count from gone group by type`)
          return Object.fromEntries(gone.rows.map((row) => [row.type, Number(row.count)] as const))
        }).pipe(Effect.orDie),
      listColumnTasks: (columnId) =>
        db
          .select({
            id: tasks.id,
            number: tasks.number,
            priority: tasks.priority,
            position: tasks.position,
            completedAt: tasks.completedAt,
          })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(and(eq(tasks.columnId, columnId), sql`${entities.deletedAt} is null`))
          .orderBy(asc(sql`${tasks.position} collate "C"`))
          .pipe(
            Effect.map((rows) => rows.map((row) => ({ ...row, id: row.id as TaskId }))),
            Effect.orDie,
          ),
      findLastTaskPosition: (columnId) =>
        db
          .select({ position: tasks.position })
          .from(tasks)
          .where(eq(tasks.columnId, columnId))
          .orderBy(sql`${tasks.position} collate "C" desc`)
          .limit(1)
          .pipe(
            Effect.map(([last]) => last?.position),
            Effect.orDie,
          ),
      updateTaskPlacement: (taskId, placement) =>
        db
          .update(tasks)
          .set(placement)
          .where(eq(tasks.id, taskId))
          .pipe(Effect.asVoid, Effect.orDie),
      listBoardTasks: (boardId) =>
        db
          .select({ id: tasks.id, columnId: tasks.columnId })
          .from(tasks)
          .innerJoin(entities, eq(entities.id, tasks.id))
          .where(and(eq(tasks.boardId, boardId), isNull(entities.deletedAt)))
          .orderBy(asc(tasks.columnId), asc(sql`${tasks.position} collate "C"`))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ id: row.id as TaskId, columnId: row.columnId as ColumnId })),
            ),
            Effect.orDie,
          ),
      updateTaskPosition: (taskId, position) =>
        db
          .update(tasks)
          .set({ position })
          .where(eq(tasks.id, taskId))
          .pipe(Effect.asVoid, Effect.orDie),
      findLabel: (labelId) =>
        db
          .select({
            id: labels.id,
            projectId: labels.projectId,
            name: labels.name,
            color: labels.color,
          })
          .from(labels)
          .where(eq(labels.id, labelId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { ...row, id: row.id as LabelId, projectId: row.projectId as ProjectId },
            ),
            Effect.orDie,
          ),
      insertLabel: (label) =>
        db
          .insert(labels)
          .values(label)
          .returning({ id: labels.id })
          .pipe(
            Effect.map(([row]) => row!.id as LabelId),
            Effect.catch(uniqueViolation),
          ),
      updateLabel: (labelId, changes) =>
        db
          .update(labels)
          .set(changes)
          .where(eq(labels.id, labelId))
          .pipe(Effect.asVoid, Effect.catch(uniqueViolation)),
      deleteLabel: (labelId) =>
        db.delete(labels).where(eq(labels.id, labelId)).pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)
