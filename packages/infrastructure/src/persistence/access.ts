/**
 * Effective-access SQL. A user's role on an item is the highest role granted to them, their teams
 * or their workspace role, on that item or its ancestors up to the nearest restricted boundary.
 *
 * Containers (projects, boards, channels, calendars) have their effective roles materialised in
 * `container_access`. Every entity carries `entities.access_path`, its chain up to that boundary,
 * kept current by triggers, so both checks are a key lookup plus an array overlap.
 *
 * Owners and admins manage all project content and every doc: `adminManaged` is evaluated at query
 * time, so it needs no materialised rows and takes effect as soon as a role changes.
 */
import type { RebuildScope } from "@audit/application/authz"
import type { ContainerType } from "@audit/domain/entity"
import type { EntityId, UserId } from "@audit/domain/ids"
import { type SQL, sql } from "drizzle-orm"

export const containerTypes: ReadonlyArray<ContainerType> = [
  "project",
  "board",
  "channel",
  "calendar",
  "space",
]
const containers = sql.raw(containerTypes.map((t) => `'${t}'`).join(", "))

/**
 * True when the entity under `alias` is in the directory every workspace member can see: a person
 * or a workspace team. A project's own team is not: it is seen by whoever sees its project.
 */
const inDirectory = (alias: string) =>
  sql`(${sql.raw(alias)}.type = 'user' or (${sql.raw(alias)}.type = 'team' and ${sql.raw(alias)}.project_id is null))`

/** True when the entity under `alias` is a project's own team and the user holds a role on that project. */
const visibleProjectTeam = (userId: SQL, alias: string) => sql`(
  ${sql.raw(alias)}.type = 'team' and exists (
    select 1 from container_access pt_ca
    where pt_ca.container_id = ${sql.raw(alias)}.project_id and pt_ca.user_id = ${userId})
)`

export const roleRank = (column: SQL) =>
  sql`case ${column} when 'manager' then 4 when 'editor' then 3 when 'commenter' then 2 when 'viewer' then 1 else 0 end`

/** True when the access entry `ae` grants something to `userId` (directly, via a team or role). */
const entryMatchesUser = (userId: SQL) => sql`(
  (ae.principal_type = 'user' and ae.principal_id = ${userId})
  or (ae.principal_type = 'team' and exists (
    select 1 from team_members tm where tm.team_id = ae.principal_id and tm.user_id = ${userId}))
  or (ae.principal_type = 'role' and ae.principal_role = (
    select wm.role from workspace_members wm where wm.user_id = ${userId}))
)`

/** Deactivated people hold no access at all, whatever their grants say. */
const activeUser = (userId: SQL) => sql`exists (
  select 1 from user_profiles act_p where act_p.user_id = ${userId} and act_p.deactivated_at is null
)`

/**
 * Node ids the user holds a grant on, as an array to overlap with `entities.access_path`. Container
 * grants come from `container_access`; item grants from `access_entries` on non-container
 * resources, so grants stored on a container never count as item grants.
 */
const grantedNodes = (userId: SQL) => sql`(
  select coalesce(array_agg(g.id), '{}') from (
    select ca.container_id as id from container_access ca
    join entities k on k.id = ca.container_id and k.type in (${containers})
    where ca.user_id = ${userId}
    union
    select ae.resource_id as id from access_entries ae
    join entities r on r.id = ae.resource_id
    where r.type not in (${containers}) and ${entryMatchesUser(userId)}
  ) g
)`

/** True when the user is a workspace owner or admin. */
const workspaceAdmin = (userId: SQL) => sql`exists (select 1 from workspace_members adm_m
    where adm_m.user_id = ${userId} and adm_m.role in ('owner', 'admin'))`

/**
 * True when the user is a workspace owner or admin and an entity of `type` in project `projectId`
 * is project content (a project, or anything carrying `project_id`) or a doc, restricted or not.
 * DMs, non-project channels and personal calendars carry no `project_id` and are not docs, so they
 * stay private, and so do a person's private docs, which `meta` (a trail row's) marks `personal`.
 * For rows whose entity is gone (purged trail subjects): live entities use `adminManaged`, which
 * also covers what sits under a doc.
 */
export const adminManagedKind = (userId: SQL, type: SQL, projectId: SQL, meta: SQL) => sql`(
  ${workspaceAdmin(userId)}
  and (${type} = 'project' or ${projectId} is not null or ${type} = 'doc')
  and (${meta} ->> 'personal') is distinct from 'true'
)`

/**
 * `adminManagedKind` for the entity under `alias`, where "a doc" is any entity whose access path
 * holds one: the doc itself and its comments and files, under a restricted space doc too. A
 * person's private docs (daily notes) are the exception: admins reach them only through the
 * recorded admin read, never through this rule.
 */
const adminManaged = (userId: SQL, alias: string) => sql`(
  ${workspaceAdmin(userId)}
  and (${sql.raw(alias)}.type = 'project' or ${sql.raw(alias)}.project_id is not null
    or exists (select 1 from entities adm_d
      where adm_d.id = any(${sql.raw(alias)}.access_path) and adm_d.type = 'doc'))
  and not exists (select 1 from docs adm_p
    where adm_p.id = any(${sql.raw(alias)}.access_path) and adm_p.personal_owner_id is not null)
)`

/** A uuid `in (…)` list; `null` (matching nothing) when empty. */
const uuidList = (values: ReadonlyArray<string>) =>
  values.length === 0
    ? sql`null`
    : sql.join(
        values.map((value) => sql`${value}::uuid`),
        sql`, `,
      )

/**
 * Each user's role on each entity, one row (`user_id`, `entity_id`, `role`) per pair that has one.
 * Soft-deleted entities keep the roles their grants gave.
 */
export const rolesOnEntities = (
  userIds: ReadonlyArray<UserId>,
  entityIds: ReadonlyArray<EntityId>,
) => {
  return sql`
  with targets as (
    select e.id, e.access_path, e.type, e.project_id from entities e
    where e.id in (${uuidList(entityIds)})
  ),
  people as (
    select p.user_id from user_profiles p where p.user_id in (${uuidList(userIds)})
  ),
  roles as (
    select p.user_id, t.id, 'viewer' as role from people p cross join targets t
    where exists (select 1 from entities d where d.id = any(t.access_path) and ${inDirectory("d")})
    union all
    select p.user_id, t.id, 'viewer' from people p cross join targets t
    where ${visibleProjectTeam(sql`p.user_id`, "t")}
    union all
    select p.user_id, t.id, 'manager' from people p cross join targets t
    where ${adminManaged(sql`p.user_id`, "t")}
    union all
    select p.user_id, t.id, ca.role from people p cross join targets t
    join container_access ca on ca.container_id = any(t.access_path) and ca.user_id = p.user_id
    join entities k on k.id = ca.container_id and k.type in (${containers})
    union all
    select p.user_id, t.id, ae.role from people p cross join targets t
    join access_entries ae on ae.resource_id = any(t.access_path)
    join entities r on r.id = ae.resource_id
    where r.type not in (${containers}) and ${entryMatchesUser(sql`p.user_id`)}
  )
  select distinct on (r.user_id, r.id) r.user_id, r.id as entity_id, r.role from roles r
  where ${activeUser(sql`r.user_id`)}
  order by r.user_id, r.id, ${roleRank(sql`r.role`)} desc
`
}

/** The user's role on one entity, or no row when they have none. */
export const roleOnEntity = (userId: UserId, entityId: EntityId) =>
  rolesOnEntities([userId], [entityId])

/**
 * Condition true when `idColumn` names an entity the user can see. Used by every list, search,
 * backlink, notification fan-out, realtime filter and AI retrieval query. The inner alias is
 * prefixed `vis_` so it never shadows the caller's aliases inside `idColumn`.
 */
export const visibleTo = (
  userId: UserId | SQL,
  idColumn: SQL,
  /**
   * Same grants, but soft-deleted entities count: "could this user see it before deletion". A
   * deleted container has no `container_access` rows left, so the grants held on its path count.
   */
  options: { readonly includeDeleted?: boolean } = {},
) => sql`(${activeUser(sql`${userId}`)}
  and exists (
    select 1 from entities vis_e
    where vis_e.id = ${idColumn} and ${options.includeDeleted === true ? sql`true` : sql`vis_e.deleted_at is null`}
      and (vis_e.access_path && ${grantedNodes(sql`${userId}`)}
        or ${adminManaged(sql`${userId}`, "vis_e")}
        or ${visibleProjectTeam(sql`${userId}`, "vis_e")}
        or exists (
          select 1 from entities vis_d
          where vis_d.id = any(vis_e.access_path) and ${inDirectory("vis_d")})
        ${
          options.includeDeleted === true
            ? sql`or (vis_e.deleted_at is not null and exists (
          select 1 from access_entries ae
          where ae.resource_id = any(vis_e.access_path) and ${entryMatchesUser(sql`${userId}`)}))`
            : sql``
        })
))`

/** Highest own grant on container `c` for member `m`. */
const ownGrant = sql`(
  select ae.role from access_entries ae
  where ae.resource_id = c.id and (
    (ae.principal_type = 'user' and ae.principal_id = m.user_id)
    or (ae.principal_type = 'team' and exists (
      select 1 from team_members tm where tm.team_id = ae.principal_id and tm.user_id = m.user_id))
    or (ae.principal_type = 'role' and ae.principal_role = m.role)
  )
  order by ${roleRank(sql`ae.role`)} desc limit 1
)`

/**
 * Statements that rebuild `container_access` for the scope: top-level containers first, then the
 * containers inside projects, which inherit unless restricted.
 */
export const rebuildContainerAccess = (scope: RebuildScope): ReadonlyArray<SQL> => {
  const userFilter = scope.userId === undefined ? sql`true` : sql`m.user_id = ${scope.userId}`
  const containerFilter =
    scope.containerId === undefined
      ? sql`true`
      : sql`(c.id = ${scope.containerId} or c.parent_id = ${scope.containerId})`
  const deleteUser = scope.userId === undefined ? sql`true` : sql`ca.user_id = ${scope.userId}`
  const deleteContainer =
    scope.containerId === undefined
      ? sql`true`
      : sql`ca.container_id in (select c.id from entities c where ${containerFilter})`
  return [
    sql`delete from container_access ca where ${deleteUser} and ${deleteContainer}`,
    sql`
      insert into container_access (container_id, user_id, role)
      select c.id, m.user_id, g.role
      from entities c
      cross join workspace_members m
      cross join lateral (select ${ownGrant} as role) g
      where c.type in (${containers}) and c.deleted_at is null
        and (c.parent_id is null or c.type = 'project')
        and g.role is not null and ${userFilter} and ${containerFilter}
      on conflict (user_id, container_id) do update set role = excluded.role`,
    sql`
      insert into container_access (container_id, user_id, role)
      select c.id, m.user_id, g.role
      from entities c
      join entities parent on parent.id = c.parent_id
      cross join workspace_members m
      cross join lateral (
        select r.role from (
          select ${ownGrant} as role
          union all
          select pa.role from container_access pa
          where not c.restricted and pa.container_id = parent.id and pa.user_id = m.user_id
        ) r where r.role is not null
        order by ${roleRank(sql`r.role`)} desc limit 1
      ) g
      where c.type in (${containers}) and c.type <> 'project' and c.deleted_at is null
        and ${userFilter} and ${containerFilter}
      on conflict (user_id, container_id) do update set role = excluded.role`,
  ]
}
