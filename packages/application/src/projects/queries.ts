import { CurrentActor } from "@audit/domain/actor"
import type { BoardId, ProjectId } from "@audit/domain/ids"
import type { AccessEntry } from "@audit/domain/projects/schema"
import { Effect } from "effect"
import { Authz } from "../authz.ts"
import { loadBoard } from "./board-read.ts"
import { ProjectReads } from "./ports.ts"
import { projectDetail, projectSummary } from "./read.ts"

/** Projects the caller can see in the sidebar; restricted projects they cannot read are excluded. */
export const sidebarProjects = () =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const ids = yield* reads.listVisibleProjectIds(yield* CurrentActor)
    return yield* Effect.forEach(ids, (id) => projectSummary(id))
  })

/**
 * Every project, for workspace admins. Projects the admin holds no role on come back as metadata
 * only (key, status, no name, no default board).
 */
export const adminProjects = () =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const authz = yield* Authz
    yield* authz.requireCapability("private.read")
    const ids = yield* reads.listProjectIds()
    return yield* Effect.forEach(ids, (id) => projectSummary(id))
  })

export const projectDetailFor = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("project.read", projectId)
    return yield* projectDetail(projectId)
  })

export const projectBoards = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const authz = yield* Authz
    yield* authz.requireOn("project.read", projectId)
    const ids = yield* reads.listBoardIds(yield* CurrentActor, projectId)
    return yield* Effect.forEach(ids, (id) => loadBoard(id))
  })

export const boardFor = (boardId: BoardId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn("board.read", boardId)
    return yield* loadBoard(boardId)
  })

export const projectLabels = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const authz = yield* Authz
    yield* authz.requireOn("project.read", projectId)
    return yield* reads.listLabels(projectId)
  })

/** Explicit grants on a project, with human-readable principal names. */
export const projectAccess = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const reads = yield* ProjectReads
    const authz = yield* Authz
    yield* authz.requireOn("project.manage_access", projectId)
    const entries = yield* reads.listAccessGrants(projectId)
    const userIds = entries.flatMap((entry) =>
      entry.principalType === "user" && entry.principalId ? [entry.principalId] : [],
    )
    const teamIds = entries.flatMap((entry) =>
      entry.principalType === "team" && entry.principalId ? [entry.principalId] : [],
    )
    const names = yield* reads.listPrincipalNames(userIds, teamIds)
    return entries.map((entry): AccessEntry => {
      const principalId = entry.principalId ?? entry.principalRole ?? ""
      const principalName =
        entry.principalType === "user"
          ? (names.users.get(principalId) ?? "")
          : entry.principalType === "team"
            ? (names.teams.get(principalId) ?? "")
            : (entry.principalRole ?? "")
      return {
        resourceId: entry.resourceId,
        principalType: entry.principalType,
        principalId,
        principalName,
        role: entry.role,
      }
    })
  })
