/**
 * Project reads shared by commands (which return the new state) and queries (which list it).
 * Authorization is the caller's job; these only load rows and compute the caller's role.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Forbidden, NotFound } from "@audit/domain/errors"
import type { ProjectId } from "@audit/domain/ids"
import type { ProjectDetail, ProjectSummary } from "@audit/domain/projects/schema"
import { Effect } from "effect"
import { ProjectReads } from "./ports.ts"

/** A project row including soft-deleted ones (admin list, restore). */
export const projectRowAny = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const [row] = yield* reads.listProjects([projectId])
    if (row === undefined) return yield* new NotFound({ entity: "project", id: projectId })
    return row
  })

/** A live (not soft-deleted) project row. */
export const projectRow = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const row = yield* projectRowAny(projectId)
    if (row.deletedAt !== null) return yield* new NotFound({ entity: "project", id: projectId })
    return row
  })

/** Fails with Forbidden when the project is archived; archived projects are read-only. */
export const assertWritable = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const row = yield* projectRow(projectId)
    if (row.status === "archived") {
      return yield* new Forbidden({ action: "write", message: "This project is archived" })
    }
  })

/** The default board is the first live board the caller can read, in position order. */
export const defaultBoardId = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const [found] = yield* reads.listDefaultBoardIds(yield* CurrentActor, [projectId])
    return found?.boardId ?? null
  })

/**
 * Sidebar and admin shape, for many projects at once, in the order given; three queries whatever
 * their number. A project the caller holds no role on is metadata only: its name is replaced by its
 * key and it has no default board. An unknown id fails with NotFound.
 */
export const projectSummaries = (projectIds: ReadonlyArray<ProjectId>) =>
  Effect.gen(function* () {
    if (projectIds.length === 0) return []
    const reads = yield* ProjectReads
    const actor = yield* CurrentActor
    const rows = new Map((yield* reads.listProjects(projectIds)).map((row) => [row.id, row]))
    const userId = actorUserId(actor)
    const roles = new Map(
      userId === null
        ? []
        : (yield* reads.listRolesOn(userId, projectIds)).map((row) => [row.entityId, row.role]),
    )
    const withRole = projectIds.filter((projectId) => roles.has(projectId))
    const boards = new Map(
      withRole.length === 0
        ? []
        : (yield* reads.listDefaultBoardIds(actor, withRole)).map((row) => [
            row.projectId,
            row.boardId,
          ]),
    )
    return yield* Effect.forEach(projectIds, (projectId) => {
      const row = rows.get(projectId)
      if (row === undefined) return Effect.fail(new NotFound({ entity: "project", id: projectId }))
      const myRole = roles.get(projectId) ?? null
      const metadataOnly = myRole === null
      return Effect.succeed({
        id: row.id,
        key: row.key,
        name: metadataOnly ? row.key : row.name,
        status: row.deletedAt !== null ? "deleted" : row.status,
        visibility: row.visibility,
        memberRole: row.memberRole,
        myRole,
        metadataOnly,
        defaultBoardId: metadataOnly ? null : (boards.get(projectId) ?? null),
        version: row.version,
      } satisfies ProjectSummary)
    })
  })

export const projectSummary = (projectId: ProjectId) =>
  projectSummaries([projectId]).pipe(Effect.map((summaries) => summaries[0]!))

export const projectDetail = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const row = yield* projectRow(projectId)
    const summary = yield* projectSummary(projectId)
    const counts = yield* reads.countTasks(yield* CurrentActor, projectId)
    return {
      ...summary,
      leadUserId: row.leadUserId,
      taskCount: counts.taskCount,
      openTaskCount: counts.openTaskCount,
      // Projects keep no archive timestamp; the entity's last change is the archive time while archived.
      archivedAt: row.status === "archived" ? row.updatedAt : null,
    } satisfies ProjectDetail
  })
