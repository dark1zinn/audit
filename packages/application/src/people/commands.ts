import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { Conflict, Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import { type UserId, UserId as UserIdSchema } from "@audit/domain/ids"
import { PersonalExport, TransferOwnershipInput } from "@audit/domain/people/schema"
import type { WorkspaceCapability } from "@audit/domain/permissions"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import * as Command from "../command.ts"
import { currentUser } from "../current-user.ts"
import { DocsReads } from "../docs/ports.ts"
import { softDeleteEntity, softDeleteTree, touchEntity } from "../entities.ts"
import { record, emit } from "../trail.ts"
import { buildPersonalExport } from "./export.ts"
import { IdentityStore } from "../identity/ports.ts"
import { PeopleStore } from "./ports.ts"

const requireCapability = (capability: WorkspaceCapability) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    yield* authz.requireCapability(capability)
  })

const memberEvent = (userId: UserId, actorId: UserId | null) =>
  emit({
    _tag: "MembersChanged",
    userId,
    entityId: userId,
    projectId: null,
    actorId,
    version: null,
  })

const loadMember = (userId: UserId) =>
  Effect.gen(function* () {
    const store = yield* PeopleStore
    const member = yield* store.lockMember(userId)
    if (member === undefined) return yield* new NotFound({ entity: "member", id: userId })
    return member
  })

const currentOwner = Effect.gen(function* () {
  const store = yield* PeopleStore
  const owner = yield* store.lockOwner()
  if (owner === undefined) return yield* new NotFound({ entity: "owner", id: "workspace" })
  return owner
})

/**
 * Hands the workspace to an active member. The caller, who must still be an owner once their
 * membership is locked, becomes an admin; any other owner keeps the role.
 */
export const transferOwnership = Command.make("people.transferOwnership", {
  input: TransferOwnershipInput,
  output: Schema.Void,
  authorize: () => requireCapability("workspace.transfer"),
  run: ({ userId }) =>
    Effect.gen(function* () {
      const store = yield* PeopleStore
      const authz = yield* Authz
      const actorId = actorUserId(yield* CurrentActor)
      const notOwner = new Forbidden({
        action: "people.transferOwnership",
        message: "Only an owner can transfer ownership",
      })
      // The outgoing owner is the caller, so only a signed-in member can hand the workspace over.
      if (actorId === null) return yield* notOwner
      if (actorId === userId) {
        return yield* new ValidationError({
          message: "This member already owns the workspace",
          field: "userId",
        })
      }
      // Both rows are locked in id order, so two opposite transfers cannot deadlock.
      const [first, second] = actorId < userId ? [actorId, userId] : [userId, actorId]
      const firstMember = yield* loadMember(first)
      const secondMember = yield* loadMember(second)
      const [caller, target] =
        first === actorId ? [firstMember, secondMember] : [secondMember, firstMember]
      if (caller.role !== "owner") return yield* notOwner
      if (target.role === "owner") {
        return yield* new ValidationError({
          message: "This member already owns the workspace",
          field: "userId",
        })
      }
      if (target.deactivatedAt !== null) {
        return yield* new Conflict({
          message: "Deactivated members cannot own the workspace",
        })
      }
      yield* store.updateMemberRole(userId, "owner")
      yield* store.updateMemberRole(actorId, "admin")
      yield* authz.rebuild({ userId })
      yield* authz.rebuild({ userId: actorId })
      yield* record({
        action: "workspace.ownership_transferred",
        entityId: userId,
        entityType: "user",
        details: { previousOwnerId: actorId },
      })
      yield* memberEvent(userId, actorId)
      yield* memberEvent(actorId, actorId)
    }),
})

/**
 * Removes a member from the workspace and anonymises them. The `user` row survives because
 * trail, comments, and messages reference it; personal state is deleted outright, and so are
 * their personal calendars and private docs (daily notes), which nobody else may keep. Open tasks
 * move to the owner so nothing is left unassigned.
 */
export const deleteMember = Command.make("people.deleteMember", {
  input: UserIdSchema,
  output: Schema.Void,
  authorize: () => requireCapability("members.delete"),
  run: (userId) =>
    Effect.gen(function* () {
      const store = yield* PeopleStore
      const authz = yield* Authz
      const actorId = actorUserId(yield* CurrentActor)
      const member = yield* loadMember(userId)
      if (actorId === userId) {
        return yield* new Forbidden({
          action: "people.deleteMember",
          message: "You cannot delete your own account",
        })
      }
      if (member.role === "owner") {
        return yield* new Conflict({
          message: "Transfer ownership before deleting the owner",
        })
      }
      const ownerId = yield* currentOwner

      const openTaskIds = yield* store.listOpenAssignedTasks(userId)
      if (openTaskIds.length > 0) {
        yield* store.insertTaskAssignees(openTaskIds, ownerId)
      }

      const ownedCalendars = yield* store.listOwnedCalendars(userId)
      const ownedEvents =
        ownedCalendars.length === 0 ? [] : yield* store.listCalendarEvents(ownedCalendars)
      for (const id of [...ownedCalendars, ...ownedEvents]) {
        yield* softDeleteEntity(id)
      }
      // Private docs go with whatever sits under them; retention purges them like any deletion.
      const personalDocs = yield* (yield* DocsReads).listPersonalDocs(userId)
      const deletedAt = new Date()
      for (const doc of personalDocs) yield* softDeleteTree(doc.id, deletedAt)

      yield* store.deletePersonalState(userId, openTaskIds)

      yield* (yield* IdentityStore).revokePendingInvitesBy(userId, deletedAt)
      yield* store.anonymiseUser(userId, deletedAt)
      yield* touchEntity(userId, { title: "Deleted member", searchText: "" })

      yield* authz.rebuild({ userId })
      yield* record({
        action: "member.deleted",
        entityId: userId,
        entityType: "user",
        details: {
          reassignedTaskCount: openTaskIds.length,
          deletedPersonalDocCount: personalDocs.length,
        },
      })
      yield* memberEvent(userId, actorId)
    }),
})

/** The caller's own data, as a downloadable bundle. Records a `me.exported` trail entry. */
export const exportMine = Command.make("people.exportMine", {
  input: Schema.Void,
  output: PersonalExport,
  authorize: () => Effect.void,
  run: () =>
    Effect.gen(function* () {
      const userId = yield* currentUser("people.exportMine")
      const bundle = yield* buildPersonalExport(userId)
      yield* record({ action: "me.exported", entityId: userId, entityType: "user" })
      return bundle
    }),
})
