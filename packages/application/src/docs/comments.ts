/**
 * Anchored comment threads on a doc. Comments reuse the `comments` table with the doc as target.
 * Each comment is an entity so it gets versions, trail and soft delete like everything else.
 */
import { CreateDocCommentInput, DocComment, UpdateDocCommentInput } from "@audit/domain/docs/schema"
import { Forbidden, NotFound, ValidationError } from "@audit/domain/errors"
import { CommentId, DocId } from "@audit/domain/ids"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { Authz } from "../authz.ts"
import { currentUser } from "../current-user.ts"
import {
  checkVersion,
  createEntity,
  lockEntity,
  softDeleteEntity,
  touchEntity,
} from "../entities.ts"
import { plainText } from "../notifications/notify.ts"
import { emit, record } from "../trail.ts"
import { boundAnchor, cleanRichDoc } from "../rich-text.ts"
import { assertWritable } from "../projects/read.ts"
import { DocsReads, DocsStore } from "./ports.ts"
import { loadDoc } from "./read.ts"

/** Live comments on a doc, oldest first. */
export const listDocComments = (docId: DocId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const authz = yield* Authz
    yield* authz.requireOn("doc.read", docId)
    const ids = yield* reads.listCommentIds(docId)
    return yield* Effect.forEach(ids, (id) => loadDocComment(id))
  })

/** One live comment with its entity version and timestamps. */
const loadDocComment = (commentId: CommentId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const comment = yield* reads.findComment(commentId)
    if (comment === undefined) return yield* new NotFound({ entity: "comment", id: commentId })
    return comment
  })

/** The doc and author a comment belongs to, for authorization. */
const commentTarget = (commentId: CommentId) =>
  Effect.gen(function* () {
    const reads = yield* DocsReads
    const target = yield* reads.findCommentTarget(commentId)
    if (target === undefined) return yield* new NotFound({ entity: "comment", id: commentId })
    return target
  })

/**
 * `commentTarget` for a comment the actor may see: a comment on a doc they cannot read answers the
 * same `NotFound` as a missing one, before any check that would tell the two apart.
 */
const visibleCommentTarget = (commentId: CommentId) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const target = yield* commentTarget(commentId)
    if (!(yield* authz.can("doc.read", target.docId))) {
      return yield* new NotFound({ entity: "comment", id: commentId })
    }
    return target
  })

export const createDocComment = Command.make("doc.comment.create", {
  input: Schema.Struct({ docId: DocId, ...CreateDocCommentInput.fields }),
  output: DocComment,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      yield* authz.requireOn("doc.comment", input.docId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* DocsStore
      const userId = yield* currentUser("doc.comment.create")
      const doc = yield* loadDoc(input.docId)
      if (doc.projectId !== null) yield* assertWritable(doc.projectId)
      if (input.parentCommentId !== undefined && input.parentCommentId !== null) {
        const parent = yield* store.findCommentOnDoc(input.docId, input.parentCommentId)
        if (parent === undefined) {
          return yield* new ValidationError({
            message: "Parent comment must be on this doc",
            field: "parentCommentId",
          })
        }
      }
      const body = yield* cleanRichDoc(input.body, "body", "message")
      const id = (yield* createEntity({
        type: "comment",
        title: "",
        searchText: plainText(body),
        parentId: input.docId,
        projectId: doc.projectId,
      })) as CommentId
      yield* store.insertComment({
        id,
        docId: input.docId,
        authorId: userId,
        anchor: input.anchor ? yield* boundAnchor(input.anchor, "anchor") : null,
        body,
        bodyText: plainText(body),
        parentCommentId: input.parentCommentId ?? null,
      })
      yield* record({
        action: "doc.comment.create",
        entityId: id,
        entityType: "comment",
        projectId: doc.projectId,
      })
      yield* emit({
        _tag: "DocChanged",
        kind: "comment_created",
        docId: input.docId,
        entityId: id,
        projectId: doc.projectId,
        actorId: userId,
        version: 1,
      })
      return yield* loadDocComment(id)
    }),
})

export const updateDocComment = Command.make("doc.comment.update", {
  input: Schema.Struct({ commentId: CommentId, ...UpdateDocCommentInput.fields }),
  output: DocComment,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      const userId = yield* currentUser("doc.comment.update")
      const target = yield* visibleCommentTarget(input.commentId)
      if (input.body !== undefined && target.authorId !== userId) {
        return yield* new Forbidden({
          action: "doc.comment.update",
          message: "Only the author can edit this comment",
        })
      }
      yield* authz.requireOn("doc.comment", target.docId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const store = yield* DocsStore
      const userId = yield* currentUser("doc.comment.update")
      const target = yield* commentTarget(input.commentId)
      const doc = yield* loadDoc(target.docId)
      const lock = yield* lockEntity(input.commentId, "comment")
      yield* checkVersion(lock, input.version, { comment: input.commentId })
      const body =
        input.body === undefined ? undefined : yield* cleanRichDoc(input.body, "body", "message")
      if (doc.projectId !== null) yield* assertWritable(doc.projectId)
      if (body !== undefined) {
        yield* store.updateComment(input.commentId, {
          body,
          bodyText: plainText(body),
          editedAt: new Date(),
        })
      }
      if (input.resolved !== undefined) {
        yield* store.updateComment(input.commentId, {
          resolvedAt: input.resolved ? new Date() : null,
        })
      }
      const version = yield* touchEntity(
        input.commentId,
        body !== undefined ? { searchText: plainText(body) } : {},
      )
      yield* record({
        action: "doc.comment.update",
        entityId: input.commentId,
        entityType: "comment",
        projectId: doc.projectId,
        details: {
          docId: target.docId,
          ...(body === undefined ? {} : { edited: true }),
          ...(input.resolved === undefined ? {} : { resolved: input.resolved }),
        },
      })
      yield* emit({
        _tag: "DocChanged",
        kind: "comment_updated",
        docId: target.docId,
        entityId: input.commentId,
        projectId: doc.projectId,
        actorId: userId,
        version,
      })
      return yield* loadDocComment(input.commentId)
    }),
})

export const deleteDocComment = Command.make("doc.comment.delete", {
  input: Schema.Struct({ commentId: CommentId }),
  output: Schema.Void,
  authorize: (input) =>
    Effect.gen(function* () {
      const authz = yield* Authz
      const userId = yield* currentUser("doc.comment.delete")
      const target = yield* visibleCommentTarget(input.commentId)
      if (target.authorId === userId) {
        yield* authz.requireOn("doc.comment", target.docId)
        return
      }
      yield* authz.requireOn("doc.delete", target.docId)
    }),
  run: (input) =>
    Effect.gen(function* () {
      const userId = yield* currentUser("doc.comment.delete")
      const target = yield* commentTarget(input.commentId)
      const doc = yield* loadDoc(target.docId)
      if (doc.projectId !== null) yield* assertWritable(doc.projectId)
      yield* softDeleteEntity(input.commentId)
      yield* record({
        action: "doc.comment.delete",
        entityId: input.commentId,
        entityType: "comment",
        projectId: doc.projectId,
      })
      yield* emit({
        _tag: "DocChanged",
        kind: "comment_deleted",
        docId: target.docId,
        entityId: input.commentId,
        projectId: doc.projectId,
        actorId: userId,
        version: null,
      })
    }),
})
