/**
 * Project, access, board, column and label writes. Each one is a named command: authorize first,
 * then change rows, bump versions, record the trail entry and emit the event in one transaction.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Conflict, Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import {
  BoardId,
  ColumnId,
  EntityId,
  LabelId,
  ProjectId,
  TeamId,
  type UserId,
  Uuid,
} from "@audit/domain/ids"
import { type ResourceAction } from "@audit/domain/permissions"
import { type ResourceRole, WorkspaceRole } from "@audit/domain/roles"
import {
  Board,
  BoardColumn,
  CreateBoardInput,
  CreateColumnInput,
  CreateLabelInput,
  CreateProjectInput,
  DeleteColumnInput,
  DeleteProjectInput,
  Label,
  MoveColumnInput,
  PrincipalInput,
  ProjectDetail,
  RenameBoardInput,
  RevokeAccessInput,
  SetBoardRestrictedInput,
  SetRestrictedInput,
  UpdateColumnInput,
  UpdateLabelInput,
  UpdateProjectInput,
  ProjectVisibility,
} from "@audit/domain/projects/schema"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import {
  checkVersion,
  createEntity,
  EntityStore,
  lockEntity,
  softDeleteTree,
  touchEntity,
} from "../entities.ts"
import { diff, emit, record } from "../trail.ts"
import { initialKeys, keyBetween, keysBetween } from "@audit/domain/ordering"
import { insertProjectCalendar } from "../calendar/commands.ts"
import { insertProjectChannel } from "../chat/commands.ts"
import { assertWritable, projectRow, projectRowAny, projectDetail } from "./read.ts"
import { boardColumnsWithCounts, loadBoard, boardRow } from "./board-read.ts"
import { completedAtFor } from "../tasks/state.ts"
import { projectSearchText } from "../search/text.ts"
import { newId } from "../shared/ids.ts"
import { type ColumnPosition, type ColumnRecord, ProjectStore } from "./ports.ts"

// --- Shared helpers ---------------------------------------------------------

const invalid = (message: string, field?: string) =>
  new ValidationError({ message, ...(field === undefined ? {} : { field }) })

const requireOn = (action: ResourceAction, id: EntityId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireOn(action, id)
  })

/**
 * Authorizes `action` on the board or project that owns a column or label. A parent the caller
 * cannot see answers the same `NotFound` naming the requested item as a missing item does.
 */
const requireOnOwner = (
  action: ResourceAction,
  ownerId: EntityId,
  item: { readonly entity: "column" | "label"; readonly id: string },
) =>
  requireOn(action, ownerId).pipe(
    Effect.catchTag("NotFound", () => Effect.fail(new NotFound(item))),
  )

const requireCapability = (capability: "projects.create" | "access.override") =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability(capability)
  })

const currentUser = (action: string) =>
  Effect.gen(function* () {
    const userId = actorUserId(yield* CurrentActor)
    if (userId === null) return yield* new Forbidden({ action, message: "Only people can do this" })
    return userId
  })

/** Positions for the default columns of a new board. */
const defaultColumns = [
  { name: "Backlog", category: "backlog" },
  { name: "To do", category: "todo" },
  { name: "In progress", category: "in_progress" },
  { name: "Done", category: "done" },
] as const

/** Key for a column placed after `afterId` (`undefined`: last, `null`: first). */
const placeAfter = (columns: ReadonlyArray<ColumnPosition>, afterId: string | null | undefined) =>
  Effect.gen(function* () {
    if (afterId === undefined) return keyBetween(columns.at(-1)?.position ?? null, null)
    if (afterId === null) return keyBetween(null, columns[0]?.position ?? null)
    const index = columns.findIndex((column) => column.id === afterId)
    if (index < 0) return yield* new NotFound({ entity: "column", id: afterId })
    return keyBetween(columns[index]!.position, columns[index + 1]?.position ?? null)
  })

const columnRow = (columnId: ColumnId) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const row = yield* store.findColumn(columnId)
    if (row === undefined) return yield* new NotFound({ entity: "column", id: columnId })
    return row
  })

/** The project a board belongs to (also checks the board is live). */
const boardProject = (boardId: BoardId) =>
  Effect.gen(function* () {
    const row = yield* boardRow(boardId)
    return row.projectId
  })

const requireBoardWritable = (boardId: BoardId) =>
  Effect.gen(function* () {
    const projectId = yield* boardProject(boardId)
    yield* assertWritable(projectId)
    return projectId
  })

const readOnlyCheck = (projectId: ProjectId) => assertWritable(projectId)

// --- Principals and access -------------------------------------------------

export interface ResolvedPrincipal {
  readonly principalType: "user" | "team"
  readonly principalId: string
  readonly principalRole: null
}
export interface ResolvedRole {
  readonly principalType: "role"
  readonly principalId: null
  readonly principalRole: WorkspaceRole
}

/** Validates a principal and decodes its id. */
export const resolvePrincipal = (principal: {
  readonly principalType: "user" | "team" | "role"
  readonly principalId: string
}): Effect.Effect<ResolvedPrincipal | ResolvedRole, ValidationError> =>
  Effect.gen(function* () {
    if (principal.principalType === "role") {
      const role = yield* Schema.decodeUnknownEffect(WorkspaceRole)(principal.principalId).pipe(
        Effect.mapError(() => invalid("Unknown workspace role", "principalId")),
      )
      return { principalType: "role", principalId: null, principalRole: role } as const
    }
    const id = yield* Schema.decodeUnknownEffect(Uuid)(principal.principalId).pipe(
      Effect.mapError(() => invalid("Invalid principal id", "principalId")),
    )
    return { principalType: principal.principalType, principalId: id, principalRole: null } as const
  })

/**
 * `resolvePrincipal` for a new grant: a person must be an active member, a team a live workspace
 * team or a team of `projectId` (the project the resource belongs to, `null` outside projects).
 * Anything else, including another project's team, is refused like an unknown id.
 */
export const resolveGrantee = (
  principal: { readonly principalType: "user" | "team" | "role"; readonly principalId: string },
  projectId: ProjectId | null,
) =>
  Effect.gen(function* () {
    const resolved = yield* resolvePrincipal(principal)
    if (resolved.principalType === "user") {
      const authz = yield* Authz
      if ((yield* authz.workspaceRole(resolved.principalId as UserId)) === null) {
        return yield* invalid("Unknown person", "principalId")
      }
    }
    if (resolved.principalType === "team") {
      const store = yield* ProjectStore
      const team = yield* store.findLiveTeamScope(resolved.principalId as TeamId)
      if (team === undefined || (team.kind === "project" && team.projectId !== projectId)) {
        return yield* invalid("Unknown team", "principalId")
      }
    }
    return resolved
  })

/** Replaces the principal's grant on a container and rebuilds its materialised access. */
const grantAccess = (
  resourceId: EntityId,
  projectId: ProjectId,
  input: typeof PrincipalInput.Type,
) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const authz = yield* Authz
    const userId = yield* currentUser("access.grant")
    const principal = yield* resolveGrantee(input, projectId)
    yield* store.deleteAccessGrant(resourceId, principal)
    yield* store.insertAccessGrants([
      {
        resourceId,
        principalType: principal.principalType,
        principalId: principal.principalId,
        principalRole: principal.principalRole,
        role: input.role,
        grantedBy: userId,
      },
    ])
    yield* authz.rebuild({ containerId: resourceId })
    return principal
  })

const revokeAccess = (resourceId: EntityId, input: typeof RevokeAccessInput.Type) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const authz = yield* Authz
    const principal = yield* resolvePrincipal(input)
    yield* store.deleteAccessGrant(resourceId, principal)
    yield* authz.rebuild({ containerId: resourceId })
  })

/**
 * Workspace visibility is stored as role grants on the project. Replaces them to match the
 * project's visibility and member role, so switching visibility takes effect immediately.
 */
const syncWorkspaceRoleAccess = (
  projectId: ProjectId,
  visibility: ProjectVisibility,
  memberRole: ResourceRole,
) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    yield* store.deleteRoleGrants(projectId)
    if (visibility !== "workspace") return
    yield* store.insertAccessGrants(
      (["owner", "admin", "member"] as const).map((role) => ({
        resourceId: projectId,
        principalType: "role" as const,
        principalId: null,
        principalRole: role,
        role: memberRole,
      })),
    )
  })

// --- Projects ---------------------------------------------------------------

export const createProject = Command.make("project.create", {
  input: CreateProjectInput,
  output: ProjectDetail,
  authorize: () => requireCapability("projects.create"),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const authz = yield* Authz
      const userId = yield* currentUser("project.create")
      const projectId = yield* newId<ProjectId>()
      const teamId = yield* newId<TeamId>()
      const boardId = yield* newId<BoardId>()
      const visibility = input.visibility ?? "workspace"
      const memberRole = input.memberRole ?? "editor"
      const teamName = `${input.name} team`

      yield* createEntity({
        id: projectId,
        type: "project",
        title: input.name,
        searchText: `${input.key} ${input.name}`,
        projectId,
        restricted: visibility === "restricted",
      })
      yield* store
        .insertProject({
          id: projectId,
          key: input.key,
          name: input.name,
          leadUserId: userId,
          visibility,
          memberRole,
        })
        .pipe(
          Effect.catchTag("UniqueViolation", () =>
            Effect.fail(new Conflict({ message: "A project with this key already exists" })),
          ),
        )

      // The project's own team holds the project's members; its lead can change settings.
      yield* createEntity({ id: teamId, type: "team", title: teamName, projectId })
      yield* store
        .insertProjectTeam({
          id: teamId,
          name: teamName,
          slug: `${input.key.toLowerCase()}-team`,
          projectId,
        })
        .pipe(
          Effect.catchTag("UniqueViolation", () =>
            Effect.fail(new Conflict({ message: "A team with this slug already exists" })),
          ),
        )
      yield* store.insertTeamLead(teamId, userId)

      const accessRows = [
        {
          resourceId: projectId,
          principalType: "team" as const,
          principalId: teamId,
          principalRole: null,
          role: "editor" as const,
          grantedBy: userId,
        },
        {
          resourceId: projectId,
          principalType: "user" as const,
          principalId: userId,
          principalRole: null,
          role: "manager" as const,
          grantedBy: userId,
        },
        ...(visibility === "workspace"
          ? (["owner", "admin", "member"] as const).map((role) => ({
              resourceId: projectId,
              principalType: "role" as const,
              principalId: null,
              principalRole: role,
              role: memberRole,
              grantedBy: userId,
            }))
          : []),
      ]
      yield* store.insertAccessGrants(accessRows)

      yield* createEntity({
        id: boardId,
        type: "board",
        title: "Board",
        parentId: projectId,
        projectId,
      })
      yield* store.insertBoard({
        id: boardId,
        projectId,
        name: "Board",
        position: keyBetween(null, null),
      })
      const keys = initialKeys(defaultColumns.length)
      yield* store.insertColumns(
        defaultColumns.map((column, index) => ({
          boardId,
          name: column.name,
          category: column.category,
          position: keys[index]!,
        })),
      )

      yield* insertProjectChannel(projectId, input.key, userId)
      yield* insertProjectCalendar(projectId, input.name, userId)
      yield* authz.rebuild({ containerId: projectId })
      yield* record({
        action: "project.created",
        entityId: projectId,
        entityType: "project",
        projectId,
      })
      yield* emit({
        _tag: "ProjectChanged",
        kind: "created",
        entityId: projectId,
        projectId,
        actorId: userId,
        version: 1,
        key: input.key,
        visibility,
      })
      return yield* projectDetail(projectId)
    }),
})

export const updateProject = Command.make("project.update", {
  input: Schema.Struct({ projectId: ProjectId, ...UpdateProjectInput.fields }),
  output: ProjectDetail,
  authorize: (input) => requireOn("project.settings", input.projectId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const authz = yield* Authz
      const userId = yield* currentUser("project.update")
      const lock = yield* lockEntity(input.projectId, "project")
      yield* checkVersion(lock, input.version)
      yield* assertWritable(input.projectId)
      const before = yield* projectRow(input.projectId)

      const visibilityChanged =
        input.visibility !== undefined && input.visibility !== before.visibility
      const after = {
        name: input.name ?? before.name,
        leadUserId: input.leadUserId === undefined ? before.leadUserId : input.leadUserId,
        visibility: input.visibility ?? before.visibility,
        memberRole: input.memberRole ?? before.memberRole,
      }
      if (
        after.leadUserId !== null &&
        after.leadUserId !== before.leadUserId &&
        (yield* authz.workspaceRole(after.leadUserId as UserId)) === null
      ) {
        return yield* invalid("The lead must be an active member", "leadUserId")
      }
      yield* store.updateProject(input.projectId, after)
      yield* touchEntity(input.projectId, {
        title: after.name,
        searchText: projectSearchText(before.key, after.name),
        restricted: after.visibility === "restricted",
      })
      const accessChanged = visibilityChanged || after.memberRole !== before.memberRole
      if (accessChanged) {
        yield* syncWorkspaceRoleAccess(input.projectId, after.visibility, after.memberRole)
        yield* authz.rebuild({ containerId: input.projectId })
      }
      yield* record({
        action: "project.updated",
        entityId: input.projectId,
        entityType: "project",
        projectId: input.projectId,
        diff: diff(
          {
            name: before.name,
            leadUserId: before.leadUserId,
            visibility: before.visibility,
            memberRole: before.memberRole,
          },
          after,
          ["name", "leadUserId", "visibility", "memberRole"],
        ),
      })
      yield* emit({
        _tag: "ProjectChanged",
        // A rename or lead change re-checks nobody's live connections; an access change does.
        kind: accessChanged ? "access_changed" : "updated",
        entityId: input.projectId,
        projectId: input.projectId,
        actorId: userId,
        version: lock.version + 1,
        key: before.key,
        visibility: after.visibility,
      })
      return yield* projectDetail(input.projectId)
    }),
})

/** Shared body of archive and unarchive: flips the status and emits the matching event. */
const setArchived = (projectId: ProjectId, archived: boolean) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const userId = yield* currentUser("project.archive")
    const before = yield* projectRow(projectId)
    if ((before.status === "archived") === archived) {
      return yield* new Conflict({
        message: archived ? "Project is already archived" : "Project is not archived",
      })
    }
    yield* store.updateProjectStatus(projectId, archived ? "archived" : "active")
    const version = yield* touchEntity(projectId)
    yield* record({
      action: archived ? "project.archived" : "project.unarchived",
      entityId: projectId,
      entityType: "project",
      projectId,
    })
    yield* emit({
      _tag: "ProjectChanged",
      kind: archived ? "archived" : "unarchived",
      entityId: projectId,
      projectId,
      actorId: userId,
      version,
      key: before.key,
      visibility: before.visibility,
    })
    return yield* projectDetail(projectId)
  })

export const archiveProject = Command.make("project.archive", {
  input: Schema.Struct({ projectId: ProjectId }),
  output: ProjectDetail,
  authorize: (input) => requireOn("project.archive", input.projectId),
  run: (input) => setArchived(input.projectId, true),
})

export const unarchiveProject = Command.make("project.unarchive", {
  input: Schema.Struct({ projectId: ProjectId }),
  output: ProjectDetail,
  authorize: (input) => requireOn("project.archive", input.projectId),
  run: (input) => setArchived(input.projectId, false),
})

/**
 * Soft-deletes the project and everything under it, all stamped with one timestamp so restore can
 * bring back exactly what this delete removed.
 */
export const deleteProject = Command.make("project.delete", {
  input: Schema.Struct({ projectId: ProjectId, ...DeleteProjectInput.fields }),
  output: Schema.Void,
  authorize: (input) => requireOn("project.delete", input.projectId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const authz = yield* Authz
      const userId = yield* currentUser("project.delete")
      const row = yield* projectRow(input.projectId)
      if (input.confirm !== row.key) {
        return yield* invalid("Type the project key to confirm", "confirm")
      }
      const now = new Date()
      yield* store.softDeleteProjectEntities(input.projectId, now)
      yield* authz.rebuild({ containerId: input.projectId })
      yield* record({
        action: "project.deleted",
        entityId: input.projectId,
        entityType: "project",
        projectId: input.projectId,
      })
      yield* emit({
        _tag: "ProjectChanged",
        kind: "deleted",
        entityId: input.projectId,
        projectId: input.projectId,
        actorId: userId,
        version: row.version + 1,
        key: row.key,
        visibility: row.visibility,
      })
    }),
})

/** Undoes a project delete: restores rows stamped with the project's own deletion time. */
export const restoreProject = Command.make("project.restore", {
  input: Schema.Struct({ projectId: ProjectId }),
  output: ProjectDetail,
  authorize: () => requireCapability("access.override"),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const authz = yield* Authz
      const userId = yield* currentUser("project.restore")
      const row = yield* projectRowAny(input.projectId)
      if (row.deletedAt === null) {
        return yield* new Conflict({ message: "Project is not deleted" })
      }
      yield* store.restoreProjectEntities(input.projectId, row.deletedAt)
      yield* authz.rebuild({ containerId: input.projectId })
      yield* record({
        action: "project.restored",
        entityId: input.projectId,
        entityType: "project",
        projectId: input.projectId,
      })
      yield* emit({
        _tag: "ProjectChanged",
        kind: "restored",
        entityId: input.projectId,
        projectId: input.projectId,
        actorId: userId,
        version: row.version + 1,
        key: row.key,
        visibility: row.visibility,
      })
      return yield* projectDetail(input.projectId)
    }),
})

/** Sets the project's visibility: `restricted` projects are visible only to granted people. */
export const setProjectRestricted = Command.make("project.set_restricted", {
  input: Schema.Struct({ projectId: ProjectId, ...SetRestrictedInput.fields }),
  output: ProjectDetail,
  authorize: (input) => requireOn("project.manage_access", input.projectId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const authz = yield* Authz
      const userId = yield* currentUser("project.set_restricted")
      const row = yield* projectRow(input.projectId)
      const visibility: ProjectVisibility = input.restricted ? "restricted" : "workspace"
      yield* store.updateProjectVisibility(input.projectId, visibility)
      const version = yield* touchEntity(input.projectId, { restricted: input.restricted })
      yield* syncWorkspaceRoleAccess(input.projectId, visibility, row.memberRole)
      yield* authz.rebuild({ containerId: input.projectId })
      yield* record({
        action: "project.visibility_changed",
        entityId: input.projectId,
        entityType: "project",
        projectId: input.projectId,
        diff: diff({ visibility: row.visibility }, { visibility }, ["visibility"]),
      })
      yield* emit({
        _tag: "ProjectChanged",
        kind: "access_changed",
        entityId: input.projectId,
        projectId: input.projectId,
        actorId: userId,
        version,
        key: row.key,
        visibility,
      })
      return yield* projectDetail(input.projectId)
    }),
})

export const grantProjectAccess = Command.make("project.grant", {
  input: Schema.Struct({ projectId: ProjectId, ...PrincipalInput.fields }),
  output: Schema.Void,
  authorize: (input) => requireOn("project.manage_access", input.projectId),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("project.grant")
      const row = yield* projectRow(input.projectId)
      yield* grantAccess(input.projectId, input.projectId, input)
      yield* record({
        action: "project.access_granted",
        entityId: input.projectId,
        entityType: "project",
        projectId: input.projectId,
        details: {
          principalType: input.principalType,
          principalId: input.principalId,
          role: input.role,
        },
      })
      yield* emit({
        _tag: "ProjectChanged",
        kind: "access_changed",
        entityId: input.projectId,
        projectId: input.projectId,
        actorId: userId,
        version: null,
        key: row.key,
        visibility: row.visibility,
      })
    }),
})

export const revokeProjectAccess = Command.make("project.revoke", {
  input: Schema.Struct({ projectId: ProjectId, ...RevokeAccessInput.fields }),
  output: Schema.Void,
  authorize: (input) => requireOn("project.manage_access", input.projectId),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("project.revoke")
      const row = yield* projectRow(input.projectId)
      yield* revokeAccess(input.projectId, input)
      yield* record({
        action: "project.access_revoked",
        entityId: input.projectId,
        entityType: "project",
        projectId: input.projectId,
        details: { principalType: input.principalType, principalId: input.principalId },
      })
      yield* emit({
        _tag: "ProjectChanged",
        kind: "access_changed",
        entityId: input.projectId,
        projectId: input.projectId,
        actorId: userId,
        version: null,
        key: row.key,
        visibility: row.visibility,
      })
    }),
})

// --- Boards -----------------------------------------------------------------

export const createBoard = Command.make("board.create", {
  input: Schema.Struct({ projectId: ProjectId, ...CreateBoardInput.fields }),
  output: Board,
  authorize: (input) => requireOn("board.create", input.projectId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const authz = yield* Authz
      const userId = yield* currentUser("board.create")
      yield* readOnlyCheck(input.projectId)
      const last = yield* store.findLastBoardPosition(input.projectId)
      const boardId = yield* newId<BoardId>()
      yield* createEntity({
        id: boardId,
        type: "board",
        title: input.name,
        parentId: input.projectId,
        projectId: input.projectId,
      })
      yield* store.insertBoard({
        id: boardId,
        projectId: input.projectId,
        name: input.name,
        position: keyBetween(last ?? null, null),
      })
      const keys = initialKeys(defaultColumns.length)
      yield* store.insertColumns(
        defaultColumns.map((column, index) => ({
          boardId,
          name: column.name,
          category: column.category,
          position: keys[index]!,
        })),
      )
      yield* authz.rebuild({ containerId: input.projectId })
      yield* record({
        action: "board.created",
        entityId: boardId,
        entityType: "board",
        projectId: input.projectId,
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "created",
        entityId: boardId,
        projectId: input.projectId,
        actorId: userId,
        version: 1,
        boardId,
        columnId: null,
      })
      return yield* loadBoard(boardId)
    }),
})

export const renameBoard = Command.make("board.rename", {
  input: Schema.Struct({ boardId: BoardId, ...RenameBoardInput.fields }),
  output: Board,
  authorize: (input) => requireOn("board.update", input.boardId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const userId = yield* currentUser("board.rename")
      const lock = yield* lockEntity(input.boardId, "board")
      yield* checkVersion(lock, input.version)
      const projectId = yield* requireBoardWritable(input.boardId)
      yield* store.updateBoardName(input.boardId, input.name)
      const version = yield* touchEntity(input.boardId, { title: input.name })
      yield* record({
        action: "board.renamed",
        entityId: input.boardId,
        entityType: "board",
        projectId,
        diff: diff({ name: lock.title }, { name: input.name }, ["name"]),
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "renamed",
        entityId: input.boardId,
        projectId,
        actorId: userId,
        version,
        boardId: input.boardId,
        columnId: null,
      })
      return yield* loadBoard(input.boardId)
    }),
})

export const deleteBoard = Command.make("board.delete", {
  input: Schema.Struct({ boardId: BoardId }),
  output: Schema.Void,
  authorize: (input) => requireOn("board.delete", input.boardId),
  run: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      const userId = yield* currentUser("board.delete")
      const projectId = yield* requireBoardWritable(input.boardId)
      // The board goes with everything below it: tasks, subtasks, their comments and attachments.
      // Restoring the project later does not bring it back: restore only revives rows stamped
      // with the project's own deletion time.
      yield* softDeleteTree(input.boardId, new Date())
      yield* authz.rebuild({ containerId: projectId })
      yield* record({
        action: "board.deleted",
        entityId: input.boardId,
        entityType: "board",
        projectId,
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "deleted",
        entityId: input.boardId,
        projectId,
        actorId: userId,
        version: null,
        boardId: input.boardId,
        columnId: null,
      })
    }),
})

export const setBoardRestricted = Command.make("board.set_restricted", {
  input: Schema.Struct({ boardId: BoardId, ...SetBoardRestrictedInput.fields }),
  output: Board,
  authorize: (input) => requireOn("board.manage_access", input.boardId),
  run: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      const userId = yield* currentUser("board.set_restricted")
      const projectId = yield* requireBoardWritable(input.boardId)
      const version = yield* touchEntity(input.boardId, { restricted: input.restricted })
      yield* authz.rebuild({ containerId: input.boardId })
      yield* record({
        action: "board.restricted_changed",
        entityId: input.boardId,
        entityType: "board",
        projectId,
        details: { restricted: input.restricted },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "restricted",
        entityId: input.boardId,
        projectId,
        actorId: userId,
        version,
        boardId: input.boardId,
        columnId: null,
      })
      return yield* loadBoard(input.boardId)
    }),
})

export const grantBoardAccess = Command.make("board.grant", {
  input: Schema.Struct({ boardId: BoardId, ...PrincipalInput.fields }),
  output: Schema.Void,
  authorize: (input) => requireOn("board.manage_access", input.boardId),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("board.grant")
      const projectId = yield* boardProject(input.boardId)
      yield* grantAccess(input.boardId, projectId, input)
      yield* record({
        action: "board.access_granted",
        entityId: input.boardId,
        entityType: "board",
        projectId,
        details: {
          principalType: input.principalType,
          principalId: input.principalId,
          role: input.role,
        },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "access_changed",
        entityId: input.boardId,
        projectId,
        actorId: userId,
        version: null,
        boardId: input.boardId,
        columnId: null,
      })
    }),
})

export const revokeBoardAccess = Command.make("board.revoke", {
  input: Schema.Struct({ boardId: BoardId, ...RevokeAccessInput.fields }),
  output: Schema.Void,
  authorize: (input) => requireOn("board.manage_access", input.boardId),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("board.revoke")
      const projectId = yield* boardProject(input.boardId)
      yield* revokeAccess(input.boardId, input)
      yield* record({
        action: "board.access_revoked",
        entityId: input.boardId,
        entityType: "board",
        projectId,
        details: { principalType: input.principalType, principalId: input.principalId },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "access_changed",
        entityId: input.boardId,
        projectId,
        actorId: userId,
        version: null,
        boardId: input.boardId,
        columnId: null,
      })
    }),
})

// --- Columns ----------------------------------------------------------------

export const createColumn = Command.make("column.create", {
  input: Schema.Struct({ boardId: BoardId, ...CreateColumnInput.fields }),
  output: BoardColumn,
  authorize: (input) => requireOn("board.update", input.boardId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const userId = yield* currentUser("column.create")
      const projectId = yield* requireBoardWritable(input.boardId)
      const position = yield* placeAfter(
        yield* store.listColumnPositions(input.boardId),
        input.afterColumnId,
      )
      const columnId = yield* store.insertColumn({
        boardId: input.boardId,
        name: input.name,
        category: input.category,
        position,
        wipLimit: input.wipLimit ?? null,
      })
      yield* record({
        action: "column.created",
        entityId: input.boardId,
        entityType: "board",
        projectId,
        details: { columnId, name: input.name },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "column_created",
        entityId: input.boardId,
        projectId,
        actorId: userId,
        version: null,
        boardId: input.boardId,
        columnId,
      })
      return {
        id: columnId,
        boardId: input.boardId,
        name: input.name,
        category: input.category,
        position,
        wipLimit: input.wipLimit ?? null,
        taskCount: 0,
      }
    }),
})

export const updateColumn = Command.make("column.update", {
  input: Schema.Struct({ columnId: ColumnId, ...UpdateColumnInput.fields }),
  output: BoardColumn,
  authorize: (input) =>
    Effect.gen(function* () {
      const row = yield* columnRow(input.columnId)
      yield* requireOnOwner("board.update", row.boardId, { entity: "column", id: input.columnId })
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const userId = yield* currentUser("column.update")
      // Locked like a task move locks its target, so no task enters with the old category.
      const row = yield* store.lockColumn(input.columnId)
      if (row === undefined) return yield* new NotFound({ entity: "column", id: input.columnId })
      const projectId = yield* requireBoardWritable(row.boardId)
      const changes = {
        name: input.name ?? row.name,
        category: input.category ?? row.category,
        wipLimit: input.wipLimit === undefined ? row.wipLimit : input.wipLimit,
      }
      yield* store.updateColumn(input.columnId, changes)
      if (changes.category !== row.category) {
        // Completion follows the category, as when a task moves between columns.
        yield* store.setColumnTasksCompletedAt(
          input.columnId,
          completedAtFor(changes.category, null, new Date()),
        )
      }
      yield* record({
        action: "column.updated",
        entityId: row.boardId,
        entityType: "board",
        projectId,
        details: { columnId: input.columnId },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "column_updated",
        entityId: row.boardId,
        projectId,
        actorId: userId,
        version: null,
        boardId: row.boardId,
        columnId: input.columnId,
      })
      const updated = (yield* boardColumnsWithCounts(row.boardId)).find(
        (column) => column.id === input.columnId,
      )
      if (!updated) return yield* new NotFound({ entity: "column", id: input.columnId })
      return updated
    }),
})

export const moveColumn = Command.make("column.move", {
  input: Schema.Struct({ columnId: ColumnId, ...MoveColumnInput.fields }),
  output: BoardColumn,
  authorize: (input) =>
    Effect.gen(function* () {
      const row = yield* columnRow(input.columnId)
      yield* requireOnOwner("board.update", row.boardId, { entity: "column", id: input.columnId })
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const userId = yield* currentUser("column.move")
      const row = yield* columnRow(input.columnId)
      const projectId = yield* requireBoardWritable(row.boardId)
      const others = (yield* store.listColumnPositions(row.boardId)).filter(
        (column) => column.id !== input.columnId,
      )
      const position = yield* placeAfter(others, input.afterColumnId)
      yield* store.updateColumnPosition(input.columnId, position)
      yield* record({
        action: "column.moved",
        entityId: row.boardId,
        entityType: "board",
        projectId,
        details: { columnId: input.columnId, afterColumnId: input.afterColumnId },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "column_moved",
        entityId: row.boardId,
        projectId,
        actorId: userId,
        version: null,
        boardId: row.boardId,
        columnId: input.columnId,
      })
      const updated = (yield* boardColumnsWithCounts(row.boardId)).find(
        (column) => column.id === input.columnId,
      )
      if (!updated) return yield* new NotFound({ entity: "column", id: input.columnId })
      return updated
    }),
})

/**
 * Prepares the board's last column for deletion: there is no column to move tasks to, so it must
 * hold no live task. Visible and hidden tasks refuse with the same error, so the answer names no
 * task; that something is there is the one signal left. Its soft-deleted tasks are purged with
 * their comments and subtasks; their files are detached and left soft-deleted, so the orphan
 * cleanup removes them and their blobs as for any other deleted item.
 */
const emptyLastColumn = (columnId: ColumnId, targetId: ColumnId | undefined) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const entities = yield* EntityStore
    if (targetId !== undefined) {
      return yield* invalid("The target column must be on the same board", "moveTasksTo")
    }
    if ((yield* store.lockColumn(columnId)) === undefined) {
      return yield* new NotFound({ entity: "column", id: columnId })
    }
    for (const task of yield* store.listColumnTasks(columnId)) {
      yield* entities.lock(task.id, "task")
    }
    if ((yield* store.listColumnTasks(columnId)).length > 0) {
      return yield* invalid(
        "A board's last column can be deleted only when it is empty",
        "columnId",
      )
    }
    const byType = yield* store.purgeDeletedColumnTasks(columnId)
    const count = Object.values(byType).reduce((total, n) => total + n, 0)
    if (count > 0) {
      yield* record({ action: "entities.purged", details: { count, byType, columnId } })
    }
  })

/**
 * Deletes a column. Tasks in it move to `moveTasksTo` (same board, appended in their current order)
 * and their completion state follows the target column's category.
 */
export const deleteColumn = Command.make("column.delete", {
  input: Schema.Struct({ columnId: ColumnId, ...DeleteColumnInput.fields }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const row = yield* columnRow(input.columnId)
      yield* requireOnOwner("board.delete", row.boardId, { entity: "column", id: input.columnId })
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const entities = yield* EntityStore
      const authz = yield* Authz
      const userId = yield* currentUser("column.delete")
      const row = yield* columnRow(input.columnId)
      const projectId = yield* requireBoardWritable(row.boardId)
      const targetId = input.moveTasksTo ?? undefined
      if (targetId === input.columnId)
        return yield* invalid("Pick a different column", "moveTasksTo")
      const others = (yield* store.listColumnPositions(row.boardId)).filter(
        (column) => column.id !== input.columnId,
      )
      let visibleCount = 0
      if (others.length === 0) {
        yield* emptyLastColumn(input.columnId, targetId)
      } else {
        // Tasks go to the target column, or (hidden and soft-deleted ones, when no target is given)
        // to the board's first other column.
        const destinationId = targetId ?? others[0]!.id
        // Both columns are locked (in id order, so two column deletes cannot deadlock) before any
        // task: task moves lock their target column first, so no task enters either column meanwhile.
        const locked = new Map<ColumnId, ColumnRecord>()
        for (const id of [input.columnId, destinationId].toSorted()) {
          const column = yield* store.lockColumn(id)
          if (column === undefined) return yield* new NotFound({ entity: "column", id })
          locked.set(id, column)
        }
        const destination = locked.get(destinationId)!
        if (destination.boardId !== row.boardId) {
          return yield* invalid("The target column must be on the same board", "moveTasksTo")
        }
        // A task can still leave the column until its row is locked; the list taken after locking
        // every listed task is final.
        for (const task of yield* store.listColumnTasks(input.columnId)) {
          yield* entities.lock(task.id, "task")
        }
        const moving = yield* store.listColumnTasks(input.columnId)
        // Only tasks the caller can see need a target; hidden ones move silently, so the refusal
        // never reveals them.
        for (const task of moving) if (yield* authz.can("task.read", task.id)) visibleCount++
        if (visibleCount > 0 && targetId === undefined) {
          return yield* invalid("Move the tasks to another column first", "moveTasksTo")
        }
        if (moving.length > 0) {
          const lastTask = yield* store.findLastTaskPosition(destination.id)
          const keys = keysBetween(lastTask ?? null, null, moving.length)
          const projectKey = (yield* projectRow(projectId)).key
          const now = new Date()
          // Each task moves like `task.move` would: locked, versioned, trailed and announced, so a
          // client holding the old version gets a Conflict and live boards follow.
          for (const [index, task] of moving.entries()) {
            const lock = yield* lockEntity(task.id, "task")
            const position = keys[index]!
            yield* store.updateTaskPlacement(task.id, {
              columnId: destination.id,
              position,
              completedAt: completedAtFor(destination.category, task.completedAt, now),
            })
            const version = yield* touchEntity(task.id)
            yield* record({
              action: "task.moved",
              entityId: task.id,
              entityType: "task",
              projectId,
              details: { from: input.columnId, to: destination.id },
            })
            yield* emit({
              _tag: "TaskChanged",
              kind: "moved",
              entityId: task.id,
              projectId,
              actorId: userId,
              version,
              boardId: row.boardId,
              columnId: destination.id,
              columnCategory: destination.category,
              position,
              title: lock.title,
              priority: task.priority,
              key: `${projectKey}-${task.number}`,
            })
          }
        }
        // Soft-deleted tasks keep their rows until the purge: they follow the live ones instead of
        // cascading away with this column.
        yield* store.moveColumnTaskRows(input.columnId, destination.id)
      }
      yield* store.deleteColumn(input.columnId)
      yield* record({
        action: "column.deleted",
        entityId: row.boardId,
        entityType: "board",
        projectId,
        details: { columnId: input.columnId, movedTasks: visibleCount },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "column_deleted",
        entityId: row.boardId,
        projectId,
        actorId: userId,
        version: null,
        boardId: row.boardId,
        columnId: input.columnId,
      })
    }),
})

// --- Labels -----------------------------------------------------------------

const labelRow = (labelId: LabelId) =>
  Effect.gen(function* () {
    const store = yield* ProjectStore
    const row = yield* store.findLabel(labelId)
    if (row === undefined) return yield* new NotFound({ entity: "label", id: labelId })
    return row
  })

export const createLabel = Command.make("label.create", {
  input: Schema.Struct({ projectId: ProjectId, ...CreateLabelInput.fields }),
  output: Label,
  authorize: (input) => requireOn("label.create", input.projectId),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const userId = yield* currentUser("label.create")
      yield* readOnlyCheck(input.projectId)
      const labelId = yield* store
        .insertLabel({ projectId: input.projectId, name: input.name, color: input.color })
        .pipe(
          Effect.catchTag("UniqueViolation", () =>
            Effect.fail(new Conflict({ message: "A label with this name already exists" })),
          ),
        )
      yield* record({
        action: "label.created",
        entityId: input.projectId,
        entityType: "project",
        projectId: input.projectId,
        details: { labelId, name: input.name, color: input.color },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "label_changed",
        entityId: input.projectId,
        projectId: input.projectId,
        actorId: userId,
        version: null,
        boardId: null,
        columnId: null,
      })
      return {
        id: labelId,
        projectId: input.projectId,
        name: input.name,
        color: input.color,
      }
    }),
})

export const updateLabel = Command.make("label.update", {
  input: Schema.Struct({ labelId: LabelId, ...UpdateLabelInput.fields }),
  output: Label,
  authorize: (input) =>
    Effect.gen(function* () {
      const label = yield* labelRow(input.labelId)
      yield* requireOnOwner("label.update", label.projectId, { entity: "label", id: input.labelId })
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const userId = yield* currentUser("label.update")
      const before = yield* labelRow(input.labelId)
      const projectId = before.projectId
      yield* readOnlyCheck(projectId)
      const after = { name: input.name ?? before.name, color: input.color ?? before.color }
      yield* store
        .updateLabel(input.labelId, after)
        .pipe(
          Effect.catchTag("UniqueViolation", () =>
            Effect.fail(new Conflict({ message: "A label with this name already exists" })),
          ),
        )
      yield* record({
        action: "label.updated",
        entityId: projectId,
        entityType: "project",
        projectId,
        diff: diff(before, after, ["name", "color"]),
        details: { labelId: input.labelId },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "label_changed",
        entityId: projectId,
        projectId,
        actorId: userId,
        version: null,
        boardId: null,
        columnId: null,
      })
      return { id: input.labelId, projectId, ...after }
    }),
})

export const deleteLabel = Command.make("label.delete", {
  input: Schema.Struct({ labelId: LabelId }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const label = yield* labelRow(input.labelId)
      yield* requireOnOwner("label.delete", label.projectId, { entity: "label", id: input.labelId })
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* ProjectStore
      const userId = yield* currentUser("label.delete")
      const label = yield* labelRow(input.labelId)
      const projectId = label.projectId
      yield* readOnlyCheck(projectId)
      yield* store.deleteLabel(input.labelId)
      yield* record({
        action: "label.deleted",
        entityId: projectId,
        entityType: "project",
        projectId,
        details: { labelId: input.labelId, name: label.name },
      })
      yield* emit({
        _tag: "BoardChanged",
        kind: "label_changed",
        entityId: projectId,
        projectId,
        actorId: userId,
        version: null,
        boardId: null,
        columnId: null,
      })
    }),
})
