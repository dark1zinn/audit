/**
 * The one place that decides who may do what. Every command and query calls it.
 */
import type { CurrentActor } from "@audit/domain/actor"
import type { Forbidden, NotFound } from "@audit/domain/errors"
import type { EntityId, UserId } from "@audit/domain/ids"
import type { ResourceAction, WorkspaceCapability } from "@audit/domain/permissions"
import type { ResourceRole, WorkspaceRole } from "@audit/domain/roles"
import { Context, type Effect } from "effect"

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
   * SQL condition: `idColumn` is an entity the actor can see. The system sees everything. Takes and
   * returns the adapter's SQL fragment type; read adapters call `visibilityCondition` instead.
   */
  readonly visible: <Fragment>(idColumn: Fragment) => Effect.Effect<Fragment, never, CurrentActor>
  /** Rebuilds materialised container access; run in the transaction that changed grants. */
  readonly rebuild: (scope: RebuildScope) => Effect.Effect<void>
}

export class Authz extends Context.Service<Authz, AuthzShape>()("@audit/application/Authz") {}
