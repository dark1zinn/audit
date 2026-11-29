/**
 * The authorization policy over an in-memory `AccessStore`: no database involved.
 */
import { describe, expect, test } from "bun:test"
import { AccessStore, Authz, type AuthzShape, authzLayer } from "@audit/application/authz"
import { type Actor, CurrentActor } from "@audit/domain/actor"
import type { EntityId, UserId } from "@audit/domain/ids"
import { defaultWorkspaceSettings } from "@audit/domain/identity/schema"
import type { ResourceAction, WorkspaceCapability } from "@audit/domain/permissions"
import type { ResourceRole, WorkspaceRole } from "@audit/domain/roles"
import { Cause, Effect, Exit, Layer, Option } from "effect"

const ana = "00000000-0000-7000-8000-00000000000a" as UserId
const live = "00000000-0000-7000-8000-0000000000e1" as EntityId
const deleted = "00000000-0000-7000-8000-0000000000e2" as EntityId
const missing = "00000000-0000-7000-8000-0000000000e3" as EntityId

interface World {
  readonly workspaceRole: WorkspaceRole | null
  /** Ana's effective role on `live` and `deleted`. */
  readonly role: ResourceRole | null
  readonly membersCanInvite?: boolean
}

const storeFor = (world: World) =>
  Layer.succeed(
    AccessStore,
    AccessStore.of({
      workspaceRole: (userId) => Effect.succeed(userId === ana ? world.workspaceRole : null),
      roleOn: (userId, entityId) =>
        Effect.succeed(userId === ana && entityId !== missing ? world.role : null),
      entityExists: (entityId, { includeDeleted }) =>
        Effect.succeed(entityId === live || (includeDeleted && entityId === deleted)),
      workspaceSettings: () =>
        Effect.succeed({
          ...defaultWorkspaceSettings,
          membersCanInvite: world.membersCanInvite ?? false,
        }),
      rebuild: () => Effect.void,
    }),
  )

const user = (role: WorkspaceRole): Actor => ({ _tag: "user", userId: ana, role })
const ai = (role: WorkspaceRole): Actor => ({ _tag: "ai", onBehalfOf: ana, role })
const system: Actor = { _tag: "system", reason: "test" }

const run = <A, E>(
  world: World,
  actor: Actor,
  use: (authz: AuthzShape) => Effect.Effect<A, E, CurrentActor>,
) =>
  Effect.runSync(
    Effect.exit(
      Effect.gen(function* () {
        return yield* use(yield* Authz)
      }).pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provide(authzLayer.pipe(Layer.provide(storeFor(world)))),
      ),
    ),
  )

const outcome = (exit: Exit.Exit<unknown, { readonly _tag: string }>) =>
  Exit.isSuccess(exit)
    ? "ok"
    : Cause.findErrorOption(exit.cause).pipe(
        Option.map((error) => error._tag),
        Option.getOrElse(() => "defect"),
      )

const requireOn = (world: World, actor: Actor, action: ResourceAction, entityId = live) =>
  outcome(run(world, actor, (authz) => authz.requireOn(action, entityId)))

const requireCapability = (world: World, actor: Actor, capability: WorkspaceCapability) =>
  outcome(run(world, actor, (authz) => authz.requireCapability(capability)))

describe("requireOn", () => {
  test("each verb needs its minimum resource role", () => {
    const cases: ReadonlyArray<[ResourceRole, ResourceAction, string]> = [
      ["viewer", "task.read", "ok"],
      ["viewer", "task.comment", "Forbidden"],
      ["commenter", "task.comment", "ok"],
      ["commenter", "task.update", "Forbidden"],
      ["editor", "task.update", "ok"],
      ["editor", "task.delete", "Forbidden"],
      ["manager", "task.delete", "ok"],
      ["manager", "doc.manage_access", "ok"],
    ]
    for (const [role, action, expected] of cases) {
      expect([
        role,
        action,
        requireOn({ workspaceRole: "member", role }, user("member"), action),
      ]).toEqual([role, action, expected])
    }
  })

  test("no role is NotFound, so the entity's existence does not leak", () => {
    expect(requireOn({ workspaceRole: "member", role: null }, user("member"), "task.update")).toBe(
      "NotFound",
    )
  })

  test("a soft-deleted or missing entity is NotFound even with a role", () => {
    const world = { workspaceRole: "owner", role: "manager" } as const
    expect(requireOn(world, user("owner"), "task.read", deleted)).toBe("NotFound")
    expect(requireOn(world, user("owner"), "task.read", missing)).toBe("NotFound")
  })

  test("the AI acts with the role of the person it acts for", () => {
    const world = { workspaceRole: "member", role: "editor" } as const
    expect(requireOn(world, ai("member"), "task.update")).toBe("ok")
    expect(requireOn(world, ai("member"), "task.delete")).toBe("Forbidden")
  })

  test("the system may act on any live entity but still gets NotFound for a gone one", () => {
    const world = { workspaceRole: null, role: null }
    expect(requireOn(world, system, "task.delete")).toBe("ok")
    expect(requireOn(world, system, "task.delete", deleted)).toBe("NotFound")
  })

  test("can is requireOn as a boolean", () => {
    const world = { workspaceRole: "member", role: "viewer" } as const
    const can = (action: ResourceAction) =>
      run(world, user("member"), (authz) => authz.can(action, live))
    expect(can("task.read")).toEqual(Exit.succeed(true))
    expect(can("task.update")).toEqual(Exit.succeed(false))
  })

  test("couldRead counts a soft-deleted entity the actor had a role on", () => {
    const cases: ReadonlyArray<[World, Actor, EntityId, boolean]> = [
      [{ workspaceRole: "member", role: "viewer" }, user("member"), deleted, true],
      [{ workspaceRole: "member", role: null }, user("member"), deleted, false],
      [{ workspaceRole: null, role: null }, system, deleted, true],
      [{ workspaceRole: null, role: null }, system, missing, false],
    ]
    for (const [world, actor, entityId, expected] of cases) {
      expect(run(world, actor, (authz) => authz.couldRead(entityId))).toEqual(
        Exit.succeed(expected),
      )
    }
  })
})

describe("requireCapability", () => {
  test("capabilities follow the workspace role", () => {
    const cases: ReadonlyArray<[WorkspaceRole, WorkspaceCapability, string]> = [
      ["admin", "workspace.settings", "ok"],
      ["member", "workspace.settings", "Forbidden"],
      ["member", "projects.create", "ok"],
      ["guest", "projects.create", "Forbidden"],
      ["admin", "members.delete", "Forbidden"],
      ["owner", "members.delete", "ok"],
    ]
    for (const [role, capability, expected] of cases) {
      const result = requireCapability({ workspaceRole: role, role: null }, user(role), capability)
      expect([role, capability, result]).toEqual([role, capability, expected])
    }
  })

  test("the stored workspace role wins over the actor's, so a deactivated person is refused", () => {
    expect(
      requireCapability({ workspaceRole: null, role: null }, user("owner"), "projects.create"),
    ).toBe("Forbidden")
    expect(
      requireCapability({ workspaceRole: "member", role: null }, user("admin"), "trail.read"),
    ).toBe("Forbidden")
  })

  test("the system may use every capability", () => {
    expect(requireCapability({ workspaceRole: null, role: null }, system, "members.delete")).toBe(
      "ok",
    )
  })

  test("the AI may use only its listed capabilities, whatever the person's role", () => {
    const world = { workspaceRole: "owner", role: null } as const
    expect(requireCapability(world, ai("owner"), "projects.create")).toBe("ok")
    expect(requireCapability(world, ai("owner"), "channels.create_public")).toBe("ok")
    expect(requireCapability(world, ai("owner"), "invites.create")).toBe("Forbidden")
    expect(requireCapability(world, ai("owner"), "workspace.settings")).toBe("Forbidden")
  })

  test("members invite only when membersCanInvite is on; admins always may", () => {
    const cases: ReadonlyArray<[WorkspaceRole, boolean, string]> = [
      ["member", false, "Forbidden"],
      ["member", true, "ok"],
      ["admin", false, "ok"],
      ["owner", false, "ok"],
      ["guest", true, "Forbidden"],
    ]
    for (const [role, membersCanInvite, expected] of cases) {
      const world = { workspaceRole: role, role: null, membersCanInvite }
      const result = requireCapability(world, user(role), "invites.create")
      expect([role, membersCanInvite, result]).toEqual([role, membersCanInvite, expected])
    }
  })
})
