/**
 * Project reads shared by commands (which return the new state) and queries (which list it).
 * Authorization is the caller's job; these only load rows and compute the caller's role.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Forbidden, NotFound } from "@audit/domain/errors"
import type { ProjectId } from "@audit/domain/ids"
import type { ProjectDetail, ProjectSummary } from "@audit/domain/projects/schema"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { ProjectReads } from "./ports.ts"

/** A project row including soft-deleted ones (admin list, restore). */
export const projectRowAny = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const row = yield* reads.findProject(projectId)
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
    return (yield* reads.findDefaultBoardId(yield* CurrentActor, projectId)) ?? null
  })

/** The caller's role on a project, `null` when none (and for the system actor). */
export const myProjectRole = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const userId = actorUserId(yield* CurrentActor)
    return userId === null ? null : yield* authz.roleOn(userId, projectId)
  })

/**
 * Sidebar and admin shape. A project the caller holds no role on is metadata only: its name is
 * replaced by its key and it has no default board.
 */
export const projectSummary = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const row = yield* projectRowAny(projectId)
    const myRole = yield* myProjectRole(projectId)
    const metadataOnly = myRole === null
    const status = row.deletedAt !== null ? "deleted" : row.status
    return {
      id: row.id,
      key: row.key,
      name: metadataOnly ? row.key : row.name,
      status,
      visibility: row.visibility,
      memberRole: row.memberRole,
      myRole,
      metadataOnly,
      defaultBoardId: metadataOnly ? null : yield* defaultBoardId(projectId),
      version: row.version,
    } satisfies ProjectSummary
  })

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
