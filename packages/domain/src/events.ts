/**
 * Domain events, published after a command commits. Consumers: realtime fan-out, notifications,
 * search indexing, embeddings and AI doc upkeep. Each feature adds its events to `DomainEvent`.
 */
import { Schema } from "effect"
import {
  BoardId,
  ChannelId,
  ColumnId,
  DocId,
  EntityId,
  MessageId,
  NotificationId,
  ProjectId,
  TaskId,
  CalendarId,
  EventId,
  UserId,
} from "./ids.ts"
import { ColumnCategory, ProjectVisibility } from "./projects/schema.ts"
import { Priority } from "./tasks/schema.ts"

/** Fields every event carries so fan-out can filter by scope and permission. */
const base = {
  /** Entity the event is about; permission checks use it. `null` for workspace-level events. */
  entityId: Schema.NullOr(EntityId),
  projectId: Schema.NullOr(ProjectId),
  actorId: Schema.NullOr(UserId),
  /** New entity version for optimistic concurrency, when the entity has one. */
  version: Schema.NullOr(Schema.Int),
}

export const MembersChanged = Schema.TaggedStruct("MembersChanged", {
  ...base,
  userId: UserId,
})
export const InvitesChanged = Schema.TaggedStruct("InvitesChanged", base)
/** `membership_changed` is the only kind that changes anyone's access. */
export const TeamsChanged = Schema.TaggedStruct("TeamsChanged", {
  ...base,
  kind: Schema.Literals(["created", "updated", "membership_changed"]),
})
export const WorkspaceUpdated = Schema.TaggedStruct("WorkspaceUpdated", base)
export const ProfileUpdated = Schema.TaggedStruct("ProfileUpdated", { ...base, userId: UserId })
/**
 * The references pointing at `entityId` changed (added, removed or re-snippeted), so its backlinks
 * did. Sent to `entity:<entityId>` subscribers who may read it; it names neither the source nor the
 * actor, which the reader may not be allowed to see.
 */
export const BacklinksChanged = Schema.TaggedStruct("BacklinksChanged", base)
/**
 * The tags `entityId` (a doc or task) carries changed. Sent to workspace subscribers who may read
 * the entity, so open tag views refresh; it names no tag, which would tell about the entity.
 */
export const TagsChanged = Schema.TaggedStruct("TagsChanged", base)

/** Project lifecycle, access and settings. `entityId` is the project id. */
export const ProjectChanged = Schema.TaggedStruct("ProjectChanged", {
  ...base,
  kind: Schema.Literals([
    "created",
    "updated",
    "archived",
    "unarchived",
    "deleted",
    "restored",
    "access_changed",
  ]),
  key: Schema.String,
  visibility: ProjectVisibility,
})

/** Boards, columns and labels. `entityId` is the board id (labels use the project id). */
export const BoardChanged = Schema.TaggedStruct("BoardChanged", {
  ...base,
  kind: Schema.Literals([
    "created",
    "renamed",
    "deleted",
    "restricted",
    "access_changed",
    "column_created",
    "column_updated",
    "column_moved",
    "column_deleted",
    "label_changed",
  ]),
  boardId: Schema.NullOr(BoardId),
  columnId: Schema.NullOr(ColumnId),
})

/**
 * Task lifecycle. `position`, `columnId`, `title` and `priority` are present only when they
 * changed, so clients patch their local card instead of refetching the board.
 */
export const TaskChanged = Schema.TaggedStruct("TaskChanged", {
  ...base,
  kind: Schema.Literals(["created", "updated", "moved", "deleted", "restored"]),
  boardId: Schema.NullOr(BoardId),
  columnId: Schema.optionalKey(Schema.NullOr(ColumnId)),
  columnCategory: Schema.optionalKey(ColumnCategory),
  position: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  priority: Schema.optionalKey(Priority),
  key: Schema.String,
})

export const CommentChanged = Schema.TaggedStruct("CommentChanged", {
  ...base,
  kind: Schema.Literals(["created", "updated", "deleted"]),
  taskId: TaskId,
})

/**
 * Doc tree, content metadata, versions and doc comments. `docId` is the doc; `entityId` is the doc
 * or the comment for comment kinds. Space docs have a `null` project.
 */
export const DocChanged = Schema.TaggedStruct("DocChanged", {
  ...base,
  kind: Schema.Literals([
    "created",
    "renamed",
    "icon_changed",
    "moved",
    "deleted",
    "restored",
    "restricted",
    "review_changed",
    "verified",
    "access_changed",
    "properties_changed",
    "edited",
    /** A save whose unsafe content was dropped; live sessions take the stored state. */
    "repaired",
    "version_created",
    "version_restored",
    "comment_created",
    "comment_updated",
    "comment_deleted",
  ]),
  docId: DocId,
})

/** Sent to the recipient's `inbox` scope only. */
export const NotificationChanged = Schema.TaggedStruct("NotificationChanged", {
  ...base,
  userId: UserId,
  notificationId: NotificationId,
  kind: Schema.Literals(["created", "updated", "read", "archived"]),
})

/**
 * Channel lifecycle, membership and settings. `entityId` is the channel id; `channelId` routes the
 * event to `channel:<id>` subscribers.
 */
export const ChannelChanged = Schema.TaggedStruct("ChannelChanged", {
  ...base,
  channelId: ChannelId,
  kind: Schema.Literals([
    "created",
    "updated",
    "archived",
    "unarchived",
    "membership_changed",
    "access_changed",
  ]),
})

/**
 * Messages, threads, reactions and pins. `entityId` is the message id; `channelId` routes the event
 * to `channel:<id>` subscribers, and the server checks the viewer can read the channel.
 */
export const MessageChanged = Schema.TaggedStruct("MessageChanged", {
  ...base,
  channelId: ChannelId,
  messageId: MessageId,
  kind: Schema.Literals([
    "created",
    "edited",
    "deleted",
    "pinned",
    "unpinned",
    "reaction_changed",
    "thread_reply",
    "purged",
  ]),
})

/** Per-user channel state: read position, mute and thread follows. Sent to `inbox` only. */
export const ReadStateChanged = Schema.TaggedStruct("ReadStateChanged", {
  ...base,
  userId: UserId,
  channelId: ChannelId,
  kind: Schema.Literals(["read", "muted_changed", "thread_followed", "thread_unfollowed"]),
})

/** A person's own preferences (editor settings). Sent to their `inbox` only, so their other tabs refetch `Me`. */
export const PreferencesChanged = Schema.TaggedStruct("PreferencesChanged", {
  ...base,
  userId: UserId,
})

/**
 * Events and occurrences. `entityId` is the event id, `calendarId` routes the event to
 * `entity:<calendarId>` subscribers, and the server checks the viewer can read the calendar.
 */
export const EventChanged = Schema.TaggedStruct("EventChanged", {
  ...base,
  calendarId: CalendarId,
  eventId: EventId,
  kind: Schema.Literals(["created", "updated", "deleted", "rsvp_changed"]),
})

export const CalendarChanged = Schema.TaggedStruct("CalendarChanged", {
  ...base,
  calendarId: CalendarId,
  kind: Schema.Literals(["created", "updated", "deleted"]),
})

export const DomainEvent = Schema.Union([
  MembersChanged,
  InvitesChanged,
  TeamsChanged,
  WorkspaceUpdated,
  ProfileUpdated,
  BacklinksChanged,
  TagsChanged,
  ProjectChanged,
  BoardChanged,
  TaskChanged,
  CommentChanged,
  NotificationChanged,
  DocChanged,
  ChannelChanged,
  MessageChanged,
  ReadStateChanged,
  PreferencesChanged,
  EventChanged,
  CalendarChanged,
])
export type DomainEvent = typeof DomainEvent.Type
