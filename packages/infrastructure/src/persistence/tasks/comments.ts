/**
 * Comment rows shared by the task reads and the task store.
 */
import { comments, entities } from "@audit/db/schema"
import type { CommentId, TaskId, UserId } from "@audit/domain/ids"

export const toComment = (row: {
  readonly id: string
  readonly taskId: string
  readonly authorId: string
  readonly body: Record<string, unknown>
  readonly bodyText: string
  readonly anchor: Record<string, unknown> | null
  readonly parentCommentId: string | null
  readonly resolvedAt: Date | null
  readonly editedAt: Date | null
  readonly createdAt: Date
  readonly version: number
}) => ({
  ...row,
  id: row.id as CommentId,
  taskId: row.taskId as TaskId,
  authorId: row.authorId as UserId,
  parentCommentId: row.parentCommentId as CommentId | null,
})

export const commentColumns = {
  id: comments.id,
  taskId: comments.targetId,
  authorId: comments.authorId,
  body: comments.body,
  bodyText: comments.bodyText,
  anchor: comments.anchor,
  parentCommentId: comments.parentCommentId,
  resolvedAt: comments.resolvedAt,
  editedAt: comments.editedAt,
  createdAt: entities.createdAt,
  version: entities.version,
}
