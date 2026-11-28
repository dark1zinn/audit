/**
 * Admin persistence over Postgres: workspace settings, sign-up requests, retention purges, secret
 * rotation and the admin console's reads.
 */
import {
  AdminReads,
  AdminStore,
  type GrantRow,
  type PurgedRow,
} from "@audit/application/admin/ports"
import {
  accessEntries,
  aiProviders,
  entities,
  files,
  invites,
  signupRequests,
  teamMembers,
  teams,
  trailEvents,
  trailKey,
  twoFactor,
  user,
  userProfiles,
  workspace,
  workspaceMembers,
} from "@audit/db/schema"
import type { FileId, UserId } from "@audit/domain/ids"
import type { ResourceRole } from "@audit/domain/roles"
import type { SignupPolicy } from "@audit/domain/identity/schema"
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { Db } from "../database.ts"
import { rolesOnEntities } from "./access.ts"
import { visibilityCondition } from "./authz.ts"
import { mergedSettings } from "./workspace-settings.ts"

/** One grant row, joined with the entity it grants access to. */
const grantColumns = {
  entityId: entities.id,
  entityTitle: entities.title,
  entityType: entities.type,
  principalType: accessEntries.principalType,
  principalId: accessEntries.principalId,
  principalRole: accessEntries.principalRole,
  role: accessEntries.role,
}

/** One output row of the purge statement. */
type PurgeRow = {
  readonly kind: "entity" | "blob"
  readonly label: string | null
  readonly storage_key: string | null
  readonly thumbnail_key: string | null
}

export const AdminStoreLive = Layer.effect(
  AdminStore,
  Effect.gen(function* () {
    const db = yield* Db
    const sqlClient = yield* SqlClient.SqlClient
    return AdminStore.of({
      updateWorkspace: (settings, columns) =>
        db
          .update(workspace)
          .set({ ...columns, settings: mergedSettings(settings), updatedAt: new Date() })
          .where(eq(workspace.id, 1))
          .pipe(Effect.asVoid, Effect.orDie),
      insertLogoFile: (file) =>
        db
          .insert(files)
          .values({
            id: file.id,
            storageKey: file.storageKey,
            thumbnailKey: null,
            name: file.name,
            mime: file.mime,
            size: file.size,
            sha256: file.sha256,
            uploadedBy: file.uploadedBy,
            scanStatus: "skipped",
          })
          .pipe(Effect.asVoid, Effect.orDie),
      updateWorkspaceLogo: (fileId) =>
        db
          .update(workspace)
          .set({ logoFileId: fileId, updatedAt: new Date() })
          .where(eq(workspace.id, 1))
          .pipe(Effect.asVoid, Effect.orDie),
      lockWorkspaceLogo: () =>
        db
          .select({ logoFileId: workspace.logoFileId })
          .from(workspace)
          .where(eq(workspace.id, 1))
          .for("update")
          .pipe(
            Effect.map((rows) => (rows[0]?.logoFileId ?? null) as FileId | null),
            Effect.orDie,
          ),
      isLogoFile: (fileId) =>
        db
          .select({ id: entities.id })
          .from(entities)
          .innerJoin(files, eq(files.id, entities.id))
          .where(
            and(
              eq(entities.id, fileId),
              eq(entities.type, "file"),
              isNull(entities.parentId),
              isNull(entities.projectId),
              isNull(entities.deletedAt),
            ),
          )
          .limit(1)
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      existsUserWithEmail: (email) =>
        db
          .select({ id: user.id })
          .from(user)
          .where(eq(user.email, email))
          .limit(1)
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      revokeSelfInvites: (email) =>
        db
          .update(invites)
          .set({ revokedAt: new Date() })
          .where(
            and(
              eq(invites.email, email),
              isNull(invites.createdBy),
              isNull(invites.revokedAt),
              eq(invites.useCount, 0),
            ),
          )
          .pipe(Effect.asVoid, Effect.orDie),
      insertSelfInvite: (invite) =>
        db
          .insert(invites)
          .values({
            tokenHash: invite.tokenHash,
            email: invite.email,
            role: "member",
            expiresAt: invite.expiresAt,
            maxUses: 1,
            createdBy: null,
            note: null,
          })
          .pipe(Effect.asVoid, Effect.orDie),
      upsertSignupRequest: ({ email, name, expiresAt }) =>
        db
          .insert(signupRequests)
          .values({ email, name, expiresAt })
          .onConflictDoUpdate({
            target: signupRequests.email,
            set: { name, expiresAt, createdAt: new Date() },
          })
          .pipe(Effect.asVoid, Effect.orDie),
      deleteLiveSignupRequest: (id) =>
        db
          .delete(signupRequests)
          .where(and(eq(signupRequests.id, id), gt(signupRequests.expiresAt, sql`now()`)))
          .returning({ email: signupRequests.email })
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      deleteSignupRequest: (id) =>
        db
          .delete(signupRequests)
          .where(eq(signupRequests.id, id))
          .returning({ id: signupRequests.id })
          .pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
      purgeTrail: (retentionDays) =>
        sqlClient<{ purged: string }>`
          select trail_purge(${retentionDays}) as purged
        `.pipe(
          Effect.map(([row]) => Number(row?.purged ?? 0)),
          Effect.orDie,
        ),
      purgeSoftDeleted: (cutoff) =>
        sqlClient<PurgeRow>`
          with recursive links(parent, child) as (
            select parent_id, id from entities where parent_id is not null
            union all select project_id, id from entities where project_id is not null
            union all select target_id, id from comments
            union all select parent_comment_id, id from comments where parent_comment_id is not null
            union all select parent_doc_id, id from docs where parent_doc_id is not null
            union all select thread_root_id, id from messages where thread_root_id is not null
            union all select recurrence_parent_id, id from events where recurrence_parent_id is not null
            union all select board_id, id from tasks
          ),
          tree(root, id) as (
            select id, id from entities where deleted_at < ${cutoff}
            union
            select tree.root, links.child from tree join links on links.parent = tree.id
          ),
          blocked as (
            select distinct tree.root from tree join entities on entities.id = tree.id
            where entities.deleted_at is null or entities.deleted_at >= ${cutoff}
          ),
          purged as (select distinct id from tree where root not in (select root from blocked)),
          blobs as (
            select files.storage_key, files.thumbnail_key
            from files join purged on purged.id = files.id
          ),
          gone as (
            delete from entities using purged where entities.id = purged.id returning entities.type
          )
          select 'entity' as kind, type as label, null::text as storage_key, null::text as thumbnail_key
          from gone
          union all
          select 'blob', null::text, storage_key, thumbnail_key from blobs
        `.pipe(
          Effect.map((rows) =>
            rows.map((row): PurgedRow => ({
              kind: row.kind,
              label: row.label,
              storageKey: row.storage_key,
              thumbnailKey: row.thumbnail_key,
            })),
          ),
          Effect.orDie,
        ),
      listSealedAiKeys: () =>
        db
          .select({
            id: aiProviders.id,
            ciphertext: aiProviders.keyCiphertext,
            nonce: aiProviders.keyNonce,
          })
          .from(aiProviders)
          .where(and(isNotNull(aiProviders.keyCiphertext), isNotNull(aiProviders.keyNonce)))
          .pipe(Effect.orDie),
      updateAiKey: (id, sealed) =>
        db
          .update(aiProviders)
          .set({ keyCiphertext: sealed.ciphertext, keyNonce: sealed.nonce })
          .where(eq(aiProviders.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      findTrailKey: () =>
        db
          .select({ ciphertext: trailKey.keyCiphertext, nonce: trailKey.keyNonce })
          .from(trailKey)
          .where(eq(trailKey.id, 1))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      updateTrailKey: (sealed) =>
        db
          .update(trailKey)
          .set({ keyCiphertext: sealed.ciphertext, keyNonce: sealed.nonce })
          .where(eq(trailKey.id, 1))
          .pipe(Effect.asVoid, Effect.orDie),
      lockTwoFactorSecrets: () =>
        db
          .select({
            id: twoFactor.id,
            secret: twoFactor.secret,
            backupCodes: twoFactor.backupCodes,
          })
          .from(twoFactor)
          .for("update")
          .pipe(Effect.orDie),
      updateTwoFactorSecrets: (id, encrypted) =>
        db
          .update(twoFactor)
          .set({ secret: encrypted.secret, backupCodes: encrypted.backupCodes })
          .where(eq(twoFactor.id, id))
          .pipe(Effect.asVoid, Effect.orDie),
      updateVapid: (value) =>
        db
          .update(workspace)
          .set({
            settings: sql`jsonb_set(${workspace.settings}, '{vapid}', ${JSON.stringify(value)}::jsonb)`,
          })
          .where(eq(workspace.id, 1))
          .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)

export const AdminReadsLive = Layer.effect(
  AdminReads,
  Effect.gen(function* () {
    const db = yield* Db
    return AdminReads.of({
      findWorkspace: () =>
        db
          .select({
            name: workspace.name,
            settings: workspace.settings,
            signupPolicy: workspace.signupPolicy,
          })
          .from(workspace)
          .where(eq(workspace.id, 1))
          .pipe(
            Effect.map((rows) => {
              const row = rows[0]
              if (row === undefined) return undefined
              return {
                name: row.name,
                settings: (row.settings ?? {}) as Record<string, unknown>,
                signupPolicy: row.signupPolicy as SignupPolicy,
              }
            }),
            Effect.orDie,
          ),
      countFileStates: () =>
        Effect.gen(function* () {
          const [orphans] = yield* db
            .select({ n: count() })
            .from(files)
            .where(isNotNull(files.unreferencedAt))
          const [soft] = yield* db
            .select({ n: count() })
            .from(files)
            .innerJoin(entities, eq(entities.id, files.id))
            .where(isNotNull(entities.deletedAt))
          return { orphaned: orphans?.n ?? 0, softDeleted: soft?.n ?? 0 }
        }).pipe(Effect.orDie),
      listMemberIds: () =>
        db
          .select({ userId: workspaceMembers.userId })
          .from(workspaceMembers)
          .pipe(
            Effect.map((rows) => rows.map((row) => row.userId as UserId)),
            Effect.orDie,
          ),
      // Same rule as `AccessStore.workspaceRole`: deactivated people hold no role.
      listActiveMemberRoles: (userIds) =>
        db
          .select({ userId: workspaceMembers.userId, role: workspaceMembers.role })
          .from(workspaceMembers)
          .innerJoin(userProfiles, eq(userProfiles.userId, workspaceMembers.userId))
          .where(
            and(inArray(workspaceMembers.userId, [...userIds]), isNull(userProfiles.deactivatedAt)),
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ userId: row.userId as UserId, role: row.role })),
            ),
            Effect.orDie,
          ),
      listTeamMemberships: (userIds) =>
        db
          .select({ userId: teamMembers.userId, teamId: teamMembers.teamId })
          .from(teamMembers)
          .where(inArray(teamMembers.userId, [...userIds]))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({ userId: row.userId as UserId, teamId: row.teamId })),
            ),
            Effect.orDie,
          ),
      listRolesOn: (userIds, entityId) =>
        db
          .execute<{ user_id: string; role: ResourceRole }>(rolesOnEntities(userIds, [entityId]))
          .pipe(
            Effect.map((result) =>
              result.rows.map((row) => ({ userId: row.user_id as UserId, role: row.role })),
            ),
            Effect.orDie,
          ),
      countPendingInvites: (now) =>
        db
          .select({ n: count() })
          .from(invites)
          .where(
            and(
              isNull(invites.revokedAt),
              gt(invites.expiresAt, now),
              sql`${invites.useCount} < ${invites.maxUses}`,
            ),
          )
          .pipe(
            Effect.map((rows) => rows[0]?.n ?? 0),
            Effect.orDie,
          ),
      countTrailEvents: () =>
        db
          .select({ n: count() })
          .from(trailEvents)
          .pipe(
            Effect.map((rows) => rows[0]?.n ?? 0),
            Effect.orDie,
          ),
      findLiveEntity: (id) =>
        db
          .select({
            id: entities.id,
            title: entities.title,
            type: entities.type,
            parentId: entities.parentId,
            restricted: entities.restricted,
          })
          .from(entities)
          .where(and(eq(entities.id, id), isNull(entities.deletedAt)))
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
      listGrantsOn: (resourceIds) =>
        db
          .select(grantColumns)
          .from(accessEntries)
          .innerJoin(entities, eq(entities.id, accessEntries.resourceId))
          .where(inArray(accessEntries.resourceId, [...resourceIds]))
          .pipe(
            Effect.map((rows): ReadonlyArray<GrantRow> => rows),
            Effect.orDie,
          ),
      listTeamsOf: (userId) =>
        db
          .select({ teamId: teamMembers.teamId, name: teams.name })
          .from(teamMembers)
          .innerJoin(teams, eq(teams.id, teamMembers.teamId))
          .where(eq(teamMembers.userId, userId))
          .pipe(Effect.orDie),
      listGrantsReaching: (viewer, { userId, teamIds, workspaceRole }) => {
        const reaches = or(
          and(eq(accessEntries.principalType, "user"), eq(accessEntries.principalId, userId)),
          teamIds.length > 0
            ? and(
                eq(accessEntries.principalType, "team"),
                inArray(accessEntries.principalId, [...teamIds]),
              )
            : undefined,
          workspaceRole !== null
            ? and(
                eq(accessEntries.principalType, "role"),
                eq(accessEntries.principalRole, workspaceRole),
              )
            : undefined,
        )
        return db
          .select({ ...grantColumns, restricted: entities.restricted })
          .from(accessEntries)
          .innerJoin(entities, eq(entities.id, accessEntries.resourceId))
          .where(
            and(
              isNull(entities.deletedAt),
              reaches,
              visibilityCondition(viewer, sql`${entities.id}`),
            ),
          )
          .pipe(Effect.orDie)
      },
      listLiveChildren: (parentIds) =>
        db
          .select({ parentId: entities.parentId, restricted: entities.restricted })
          .from(entities)
          .where(and(isNull(entities.deletedAt), inArray(entities.parentId, [...parentIds])))
          .pipe(Effect.orDie),
      listExportMembers: () =>
        db
          .select({
            userId: user.id,
            name: user.name,
            email: user.email,
            role: workspaceMembers.role,
          })
          .from(workspaceMembers)
          .innerJoin(user, eq(user.id, workspaceMembers.userId))
          .pipe(Effect.orDie),
      listExportEntities: (viewer, after, limit) =>
        db
          .select({
            id: entities.id,
            type: entities.type,
            title: entities.title,
            projectId: entities.projectId,
            parentId: entities.parentId,
            createdBy: entities.createdBy,
          })
          .from(entities)
          .where(
            and(
              isNull(entities.deletedAt),
              visibilityCondition(viewer, sql`${entities.id}`),
              after === null ? undefined : gt(entities.id, after),
            ),
          )
          .orderBy(asc(entities.id))
          .limit(limit)
          .pipe(Effect.orDie),
      listPendingSignups: () =>
        db
          .select({
            id: signupRequests.id,
            name: signupRequests.name,
            email: signupRequests.email,
            requestedAt: signupRequests.createdAt,
          })
          .from(signupRequests)
          .where(gt(signupRequests.expiresAt, sql`now()`))
          .orderBy(asc(signupRequests.createdAt))
          .pipe(Effect.orDie),
      findLatestTrailCount: (action) =>
        db
          .select({
            seq: trailEvents.seq,
            at: trailEvents.at,
            count: sql<number | null>`(${trailEvents.meta}->'details'->>'count')::int`,
          })
          .from(trailEvents)
          .where(eq(trailEvents.action, action))
          .orderBy(desc(trailEvents.seq))
          .limit(1)
          .pipe(
            Effect.map((rows) => rows[0]),
            Effect.orDie,
          ),
    })
  }),
)
