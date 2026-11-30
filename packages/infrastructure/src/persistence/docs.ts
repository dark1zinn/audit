/**
 * Docs persistence: doc rows with their entity fields, versions, access grants and doc comments.
 */
import {
  type DailyScope,
  type DocRow,
  DocsReads,
  DocsStore,
  type DocPrincipal,
} from "@audit/application/docs/ports"
import {
  accessEntries,
  comments,
  docAnchors,
  docs,
  docVersions,
  entities,
  projects,
  userProfiles,
} from "@audit/db/schema"
import type { DocComment, DocProperties } from "@audit/domain/docs/schema"
import type { CommentId, DocId, EntityId, ProjectId, UserId } from "@audit/domain/ids"
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../database.ts"
import { visibilityCondition } from "./authz.ts"

/** Docs of a daily-notes scope: a person's private docs, or a project's shared ones. */
const dailyScope = (scope: DailyScope) =>
  scope.ownerId === undefined
    ? and(eq(docs.projectId, scope.projectId), isNull(docs.personalOwnerId))
    : and(eq(docs.personalOwnerId, scope.ownerId), isNull(docs.projectId))

/** Matches the access row for one principal on one doc. */
const principalMatch = (docId: DocId, principal: DocPrincipal) =>
  principal.principalType === "role"
    ? and(
        eq(accessEntries.resourceId, docId),
        eq(accessEntries.principalType, "role"),
        eq(accessEntries.principalRole, principal.principalRole),
      )
    : and(
        eq(accessEntries.resourceId, docId),
        eq(accessEntries.principalType, principal.principalType),
        eq(accessEntries.principalId, principal.principalId),
      )

export const DocsStoreLive = Layer.effect(
  DocsStore,
  Effect.gen(function* () {
    const db = yield* Db

    return DocsStore.of({
      findEntity: (id) =>
        db
          .select({
            type: entities.type,
            projectId: entities.projectId,
            createdBy: entities.createdBy,
            deletedAt: entities.deletedAt,
          })
          .from(entities)
          .where(eq(entities.id, id))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : {
                    type: row.type,
                    projectId: row.projectId as ProjectId | null,
                    createdBy: row.createdBy as UserId | null,
                    deletedAt: row.deletedAt,
                  },
            ),
            Effect.orDie,
          ),

      insertDoc: (doc) => db.insert(docs).values(doc).pipe(Effect.asVoid, Effect.orDie),

      updateDoc: (docId, patch) =>
        db.update(docs).set(patch).where(eq(docs.id, docId)).pipe(Effect.asVoid, Effect.orDie),

      updateSearchText: (docId, searchText, at) =>
        db
          .update(entities)
          .set({ searchText, updatedAt: at })
          .where(eq(entities.id, docId))
          .pipe(Effect.asVoid, Effect.orDie),

      updateSubtreeProject: (docId, projectId) =>
        db
          .execute(
            sql`
              with recursive subtree(id) as (
                select id from entities where parent_id = ${docId}
                union all
                select e.id from entities e join subtree s on e.parent_id = s.id
              ) cycle id set is_cycle using visited,
              moved as (
                update entities set project_id = ${projectId}
                where id in (select id from subtree)
                returning id
              )
              update docs set project_id = ${projectId} where id in (select id from moved)`,
          )
          .pipe(Effect.asVoid, Effect.orDie),

      deleteAccess: (docId, principal) =>
        db
          .delete(accessEntries)
          .where(principalMatch(docId, principal))
          .pipe(Effect.asVoid, Effect.orDie),

      insertAccess: (grant) =>
        db
          .insert(accessEntries)
          .values({
            resourceId: grant.docId,
            principalType: grant.principal.principalType,
            principalId: grant.principal.principalId,
            principalRole: grant.principal.principalRole,
            role: grant.role,
            grantedBy: grant.grantedBy,
          })
          .pipe(Effect.asVoid, Effect.orDie),

      insertVersion: (docId, state, kind, label, createdBy) =>
        db
          .insert(docVersions)
          .values({
            docId,
            version: sql`(select coalesce(max(${docVersions.version}), 0) + 1 from ${docVersions} where ${docVersions.docId} = ${docId})`,
            snapshot: state.snapshot,
            content: state.content,
            label,
            kind,
            createdBy,
          })
          .returning({ version: docVersions.version })
          .pipe(
            Effect.map(([row]) => row!.version),
            Effect.orDie,
          ),

      findVersionSnapshot: (versionId) =>
        db
          .select({
            docId: docVersions.docId,
            version: docVersions.version,
            snapshot: docVersions.snapshot,
            content: docVersions.content,
          })
          .from(docVersions)
          .where(eq(docVersions.id, versionId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined ? undefined : { ...row, docId: row.docId as DocId },
            ),
            Effect.orDie,
          ),

      listCompactionCandidates: (thresholdBytes) =>
        db
          .select({ id: docs.id })
          .from(docs)
          .innerJoin(entities, eq(entities.id, docs.id))
          .where(
            and(isNull(entities.deletedAt), sql`octet_length(${docs.ydoc}) > ${thresholdBytes}`),
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as DocId)),
            Effect.orDie,
          ),

      replaceYdocIfUnchanged: (docId, expected, replacement) =>
        db
          .update(docs)
          .set({ ydoc: replacement })
          .where(and(eq(docs.id, docId), eq(docs.ydoc, expected)))
          .returning({ id: docs.id })
          .pipe(
            Effect.map((replaced) => replaced.length > 0),
            Effect.orDie,
          ),

      listReviewDue: (now) =>
        db
          .select({
            id: docs.id,
            title: entities.title,
            projectId: docs.projectId,
            ownerUserId: docs.ownerUserId,
            reviewNotifiedAt: docs.reviewNotifiedAt,
          })
          .from(docs)
          .innerJoin(entities, eq(entities.id, docs.id))
          .where(
            and(
              isNull(entities.deletedAt),
              isNotNull(docs.ownerUserId),
              isNotNull(docs.reviewEveryDays),
              sql`coalesce(${docs.verifiedAt}, ${entities.createdAt}) + make_interval(days => ${docs.reviewEveryDays}) <= ${now}`,
              or(
                isNull(docs.reviewNotifiedAt),
                sql`${docs.reviewNotifiedAt} <= ${now} - make_interval(days => ${docs.reviewEveryDays})`,
              ),
            ),
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                id: row.id as DocId,
                title: row.title,
                projectId: row.projectId as ProjectId | null,
                ownerUserId: row.ownerUserId as UserId | null,
                reviewNotifiedAt: row.reviewNotifiedAt,
              })),
            ),
            Effect.orDie,
          ),

      markReviewNotified: (docId, at) =>
        db
          .update(docs)
          .set({ reviewNotifiedAt: at })
          .where(eq(docs.id, docId))
          .pipe(Effect.asVoid, Effect.orDie),

      findCommentOnDoc: (docId, commentId) =>
        db
          .select({ id: comments.id })
          .from(comments)
          .where(and(eq(comments.id, commentId), eq(comments.targetId, docId)))
          .pipe(
            Effect.map(([row]) => row?.id as CommentId | undefined),
            Effect.orDie,
          ),

      insertComment: (comment) =>
        db
          .insert(comments)
          .values({
            id: comment.id,
            targetId: comment.docId,
            authorId: comment.authorId,
            anchor: comment.anchor,
            body: comment.body,
            bodyText: comment.bodyText,
            parentCommentId: comment.parentCommentId,
          })
          .pipe(Effect.asVoid, Effect.orDie),

      updateComment: (commentId, patch) =>
        db
          .update(comments)
          .set(patch)
          .where(eq(comments.id, commentId))
          .pipe(Effect.asVoid, Effect.orDie),

      setProjectDailyNotes: (projectId, enabled) =>
        db
          .update(projects)
          .set({ dailyNotes: enabled })
          .where(eq(projects.id, projectId))
          .pipe(Effect.asVoid, Effect.orDie),
      deleteAnchors: (docId, anchorIds) =>
        anchorIds.length === 0
          ? Effect.void
          : db
              .delete(docAnchors)
              .where(and(eq(docAnchors.docId, docId), inArray(docAnchors.anchorId, [...anchorIds])))
              .pipe(Effect.asVoid, Effect.orDie),

      upsertAnchors: (docId, anchors) =>
        anchors.length === 0
          ? Effect.void
          : db
              .insert(docAnchors)
              .values(anchors.map((anchor) => ({ docId, ...anchor })))
              .onConflictDoUpdate({
                target: [docAnchors.docId, docAnchors.anchorId],
                set: {
                  kind: sql`excluded.kind`,
                  text: sql`excluded.text`,
                  position: sql`excluded.position`,
                },
              })
              .pipe(Effect.asVoid, Effect.orDie),
    })
  }),
)

export const DocsReadsLive = Layer.effect(
  DocsReads,
  Effect.gen(function* () {
    const db = yield* Db

    /** Live doc rows matching `where`, ordered by position. */
    const selectDocs = (where: SQL | undefined) =>
      db
        .select({
          id: docs.id,
          parentId: entities.parentId,
          parentDocId: docs.parentDocId,
          projectId: docs.projectId,
          title: entities.title,
          icon: docs.icon,
          position: docs.position,
          restricted: entities.restricted,
          reviewEveryDays: docs.reviewEveryDays,
          ownerUserId: docs.ownerUserId,
          verifiedAt: docs.verifiedAt,
          lastEditedAt: docs.lastEditedAt,
          updatedAt: entities.updatedAt,
          version: entities.version,
          createdAt: entities.createdAt,
          createdBy: entities.createdBy,
          personalOwnerId: docs.personalOwnerId,
          dailyDate: docs.dailyDate,
          dailyFolder: docs.dailyFolder,
          properties: docs.properties,
          aliases: docs.aliases,
        })
        .from(docs)
        .innerJoin(entities, eq(entities.id, docs.id))
        .where(and(isNull(entities.deletedAt), where))
        .orderBy(asc(docs.position))
        .pipe(
          Effect.map((rows) =>
            rows.map((row): DocRow => ({
              id: row.id as DocId,
              parentId: row.parentId as EntityId,
              parentDocId: row.parentDocId as DocId | null,
              projectId: row.projectId as ProjectId | null,
              title: row.title,
              icon: row.icon,
              position: row.position,
              restricted: row.restricted,
              reviewEveryDays: row.reviewEveryDays,
              ownerUserId: row.ownerUserId as UserId | null,
              verifiedAt: row.verifiedAt,
              lastEditedAt: row.lastEditedAt,
              updatedAt: row.updatedAt,
              version: row.version,
              createdAt: row.createdAt,
              createdBy: row.createdBy as UserId | null,
              personalOwnerId: row.personalOwnerId as UserId | null,
              dailyDate: row.dailyDate,
              dailyFolder: row.dailyFolder,
              properties: row.properties as DocProperties,
              aliases: row.aliases,
            })),
          ),
          Effect.orDie,
        )

    /** Version rows matching `where`, newest first, with their JSON content. */
    const selectVersions = (where: SQL | undefined) =>
      db
        .select({
          id: docVersions.id,
          docId: docVersions.docId,
          version: docVersions.version,
          label: docVersions.label,
          kind: docVersions.kind,
          createdBy: docVersions.createdBy,
          createdAt: docVersions.createdAt,
          content: docVersions.content,
        })
        .from(docVersions)
        .where(where)
        .orderBy(desc(docVersions.version))
        .pipe(Effect.orDie)

    return DocsReads.of({
      findDoc: (docId) => selectDocs(eq(docs.id, docId)).pipe(Effect.map(([row]) => row)),

      listDocsUnder: (parentId) => selectDocs(eq(entities.parentId, parentId)),

      listProjectDocs: (viewer, projectId) =>
        selectDocs(
          and(eq(docs.projectId, projectId), visibilityCondition(viewer, sql`${entities.id}`)),
        ),

      listSpaceDocs: (viewer) =>
        selectDocs(and(isNull(docs.projectId), visibilityCondition(viewer, sql`${entities.id}`))),

      listSubtreeIds: (docId) =>
        db
          .select({ id: docs.id })
          .from(docs)
          .where(
            sql`${docs.id} in (
              with recursive subtree as (
                select id from docs where id = ${docId}
                union all
                select d.id from docs d join subtree s on d.parent_doc_id = s.id
              ) cycle id set is_cycle using visited
              select id from subtree
            )`,
          )
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as DocId)),
            Effect.orDie,
          ),

      findDocState: (docId) =>
        db
          .select({ ydoc: docs.ydoc, content: docs.content })
          .from(docs)
          .where(eq(docs.id, docId))
          .pipe(
            Effect.map(([row]) => ({
              ydoc: row?.ydoc ?? null,
              content: row?.content ?? null,
            })),
            Effect.orDie,
          ),

      findDocContent: (docId) =>
        db
          .select({
            title: entities.title,
            content: docs.content,
            properties: docs.properties,
            aliases: docs.aliases,
          })
          .from(docs)
          .innerJoin(entities, eq(entities.id, docs.id))
          .where(eq(docs.id, docId))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { ...row, properties: row.properties as DocProperties },
            ),
            Effect.orDie,
          ),

      findDocProjectStatus: (docId) =>
        db
          .select({ status: projects.status })
          .from(docs)
          .leftJoin(projects, eq(projects.id, docs.projectId))
          .where(eq(docs.id, docId))
          .limit(1)
          .pipe(
            Effect.map(([row]) => row?.status ?? null),
            Effect.orDie,
          ),

      listVersions: (docId) => selectVersions(eq(docVersions.docId, docId)),

      findVersion: (docId, versionId) =>
        selectVersions(and(eq(docVersions.id, versionId), eq(docVersions.docId, docId))).pipe(
          Effect.map(([row]) => row),
        ),

      findVersionByNumber: (docId, version) =>
        selectVersions(and(eq(docVersions.docId, docId), eq(docVersions.version, version))).pipe(
          Effect.map(([row]) => row),
        ),

      listCommentIds: (docId) =>
        db
          .select({ id: comments.id })
          .from(comments)
          .innerJoin(entities, eq(entities.id, comments.id))
          .where(and(eq(comments.targetId, docId), isNull(entities.deletedAt)))
          .orderBy(asc(entities.createdAt))
          .pipe(
            Effect.map((rows) => rows.map((row) => row.id as CommentId)),
            Effect.orDie,
          ),

      findComment: (commentId) =>
        db
          .select({
            id: comments.id,
            docId: comments.targetId,
            authorId: comments.authorId,
            anchor: comments.anchor,
            body: comments.body,
            bodyText: comments.bodyText,
            parentCommentId: comments.parentCommentId,
            resolvedAt: comments.resolvedAt,
            editedAt: comments.editedAt,
            createdAt: entities.createdAt,
            version: entities.version,
          })
          .from(comments)
          .innerJoin(entities, eq(entities.id, comments.id))
          .where(and(eq(comments.id, commentId), isNull(entities.deletedAt)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : ({
                    id: row.id as CommentId,
                    docId: row.docId as DocId,
                    authorId: row.authorId as UserId,
                    body: row.body,
                    bodyText: row.bodyText,
                    anchor: row.anchor,
                    parentCommentId: row.parentCommentId as CommentId | null,
                    resolvedAt: row.resolvedAt,
                    editedAt: row.editedAt,
                    createdAt: row.createdAt,
                    version: row.version,
                  } satisfies DocComment),
            ),
            Effect.orDie,
          ),

      findCommentTarget: (commentId) =>
        db
          .select({ docId: comments.targetId, authorId: comments.authorId })
          .from(comments)
          .innerJoin(entities, eq(entities.id, comments.id))
          .where(and(eq(comments.id, commentId), isNull(entities.deletedAt)))
          .pipe(
            Effect.map(([row]) =>
              row === undefined
                ? undefined
                : { docId: row.docId as DocId, authorId: row.authorId as UserId },
            ),
            Effect.orDie,
          ),

      findDailyFolder: (scope) =>
        selectDocs(and(dailyScope(scope), eq(docs.dailyFolder, true))).pipe(
          Effect.map(([row]) => row),
        ),

      findDailyNote: (scope, date) =>
        selectDocs(and(dailyScope(scope), eq(docs.dailyDate, date))).pipe(
          Effect.map(([row]) => row),
        ),

      listPersonalDocs: (ownerId) => selectDocs(eq(docs.personalOwnerId, ownerId)),

      projectDailyNotes: (projectId) =>
        db
          .select({ enabled: projects.dailyNotes })
          .from(projects)
          .where(eq(projects.id, projectId))
          .pipe(
            Effect.map(([row]) => row?.enabled ?? false),
            Effect.orDie,
          ),

      findTimezone: (userId) =>
        db
          .select({ timezone: userProfiles.timezone })
          .from(userProfiles)
          .where(eq(userProfiles.userId, userId))
          .pipe(
            Effect.map(([row]) => row?.timezone ?? "UTC"),
            Effect.orDie,
          ),
      listAnchors: (docId) =>
        db
          .select({
            anchorId: docAnchors.anchorId,
            kind: docAnchors.kind,
            text: docAnchors.text,
            position: docAnchors.position,
          })
          .from(docAnchors)
          .where(eq(docAnchors.docId, docId))
          .orderBy(asc(docAnchors.position))
          .pipe(Effect.orDie),

      listVisibleDocsTitled: (viewer, titles) =>
        titles.length === 0
          ? Effect.succeed([])
          : selectDocs(
              and(
                or(
                  inArray(
                    sql`lower(${entities.title})`,
                    titles.map((title) => title.toLowerCase()),
                  ),
                  sql`exists (select 1 from unnest(${docs.aliases}) as a(alias) where lower(a.alias) in ${titles.map((title) => title.toLowerCase())})`,
                ),
                visibilityCondition(viewer, sql`${entities.id}`),
              ),
            ),
    })
  }),
)
