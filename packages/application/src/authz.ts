/**
 * The one place that decides who may do what. Every command and query calls it.
 *
 * `Authz` holds the policy; `AccessStore` is the narrow data port it reads roles and settings from.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Forbidden, NotFound } from "@audit/domain/errors"
import type { EntityId, UserId } from "@audit/domain/ids"
import type { WorkspaceSettings } from "@audit/domain/identity/schema"
import {
  aiCapabilities,
  hasCapability,
  minimumRole,
  type ResourceAction,
  type WorkspaceCapability,
} from "@audit/domain/permissions"
import { type ResourceRole, roleAtLeast, type WorkspaceRole } from "@audit/domain/roles"
import { Context, Effect, Layer } from "effect"

export interface RebuildScope {
  readonly userId?: UserId
  /** Rebuild this container and the containers inside it. */
  readonly containerId?: EntityId
}

export interface AuthzShape {
  /** Workspace role of an active member, `null` for strangers and deactivated people. */
  readonly workspaceRole: (userId: UserId) => Effect.Effect<WorkspaceRole | null>
  readonly roleOn: (userId: UserId, entityId: EntityId) => Effect.Effect<ResourceRole | null>
  /**
   * Fails with `NotFound` when the actor cannot see the entity (so its existence does not leak) and
   * with `Forbidden` when they can see it but lack the role for `action`.
   */
  readonly requireOn: (
    action: ResourceAction,
    entityId: EntityId,
  ) => Effect.Effect<void, Forbidden | NotFound, CurrentActor>
  readonly requireCapability: (
    capability: WorkspaceCapability,
  ) => Effect.Effect<void, Forbidden, CurrentActor>
  readonly can: (
    action: ResourceAction,
    entityId: EntityId,
  ) => Effect.Effect<boolean, never, CurrentActor>
  /**
   * Like `can("entity.read", …)`, but a soft-deleted entity counts: whether the actor could read
   * it before it was deleted. Only for telling people about a deletion.
   */
  readonly couldRead: (entityId: EntityId) => Effect.Effect<boolean, never, CurrentActor>
  /**
   * `can(action, entityId)` for many users, as event fan-out needs it (with `includeDeleted`,
   * `couldRead`). The returned check looks the entity up at most once and each user's role at most
   * once, however often it runs, so keep it only as long as its answers may be reused (one event).
   * `null` (a non-user actor) checks existence alone, as `can` does.
   */
  readonly readersOf: (
    action: ResourceAction,
    entityId: EntityId,
    options: { readonly includeDeleted: boolean },
  ) => Effect.Effect<(userId: UserId | null) => Effect.Effect<boolean>>
  /** Rebuilds materialised container access; run in the transaction that changed grants. */
  readonly rebuild: (scope: RebuildScope) => Effect.Effect<void>
}

export class Authz extends Context.Service<Authz, AuthzShape>()("@audit/application/Authz") {}

export interface AccessStoreShape {
  /** Workspace role of an active member, `null` for strangers and deactivated people. */
  readonly workspaceRole: (userId: UserId) => Effect.Effect<WorkspaceRole | null>
  /** Effective resource role on the entity, ignoring whether it is soft-deleted. */
  readonly roleOn: (userId: UserId, entityId: EntityId) => Effect.Effect<ResourceRole | null>
  /** `includeDeleted`: soft-deleted entities count as existing. */
  readonly entityExists: (
    entityId: EntityId,
    options: { readonly includeDeleted: boolean },
  ) => Effect.Effect<boolean>
  /** The declared workspace settings; keys never stored or no longer valid read as defaults. */
  readonly workspaceSettings: () => Effect.Effect<WorkspaceSettings>
  /** Rebuilds materialised container access; run in the transaction that changed grants. */
  readonly rebuild: (scope: RebuildScope) => Effect.Effect<void>
}

export class AccessStore extends Context.Service<AccessStore, AccessStoreShape>()(
  "@audit/application/AccessStore",
) {}

export const authzLayer: Layer.Layer<Authz, never, AccessStore> = Layer.effect(
  Authz,
  Effect.gen(function* () {
    const store = yield* AccessStore

    const requireOn = (action: ResourceAction, entityId: EntityId) =>
      Effect.gen(function* () {
        const actor = yield* CurrentActor
        const userId = actorUserId(actor)
        if (userId === null) {
          if (yield* store.entityExists(entityId, { includeDeleted: false })) return
          return yield* new NotFound({ entity: "entity", id: entityId })
        }
        const role = yield* store.roleOn(userId, entityId)
        if (role === null || !(yield* store.entityExists(entityId, { includeDeleted: false }))) {
          return yield* new NotFound({ entity: "entity", id: entityId })
        }
        if (!roleAtLeast(role, minimumRole(action))) {
          return yield* new Forbidden({
            action,
            message: `${action} needs the ${minimumRole(action)} role`,
          })
        }
      })

    const requireCapability = (capability: WorkspaceCapability) =>
      Effect.gen(function* () {
        const actor = yield* CurrentActor
        if (actor._tag === "system") return
        if (actor._tag === "ai" && aiCapabilities[capability] !== true) {
          return yield* new Forbidden({ action: capability, message: "Not available to the AI" })
        }
        const role = yield* store.workspaceRole(actorUserId(actor) as UserId)
        if (role === null || !hasCapability(role, capability)) {
          return yield* new Forbidden({
            action: capability,
            message: `${capability} is not allowed`,
          })
        }
        if (capability === "invites.create" && role === "member") {
          const settings = yield* store.workspaceSettings()
          if (!settings.membersCanInvite) {
            return yield* new Forbidden({
              action: capability,
              message: "Members may not invite people in this workspace",
            })
          }
        }
      })

    return Authz.of({
      workspaceRole: store.workspaceRole,
      roleOn: store.roleOn,
      requireOn,
      requireCapability,
      can: (action, entityId) =>
        requireOn(action, entityId).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      couldRead: (entityId) =>
        Effect.gen(function* () {
          // `roleOn` ignores `deletedAt`, so the grants that applied before deletion still count.
          const userId = actorUserId(yield* CurrentActor)
          if (userId !== null && (yield* store.roleOn(userId, entityId)) === null) return false
          return yield* store.entityExists(entityId, { includeDeleted: true })
        }),
      readersOf: (action, entityId, { includeDeleted }) =>
        Effect.gen(function* () {
          const exists = yield* Effect.cached(store.entityExists(entityId, { includeDeleted }))
          const byUser = new Map<UserId, Effect.Effect<boolean>>()
          return (userId: UserId | null) =>
            Effect.gen(function* () {
              if (userId === null) return yield* exists
              let check = byUser.get(userId)
              if (check === undefined) {
                check = yield* Effect.cached(
                  Effect.gen(function* () {
                    const role = yield* store.roleOn(userId, entityId)
                    if (role === null || !roleAtLeast(role, minimumRole(action))) return false
                    return yield* exists
                  }),
                )
                byUser.set(userId, check)
              }
              return yield* check
            })
        }),
      rebuild: store.rebuild,
    })
  }),
)
