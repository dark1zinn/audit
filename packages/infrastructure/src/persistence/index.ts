/**
 * Every Postgres persistence adapter. Requires `Db` and `SqlClient` from `databaseLayer`.
 */
import { authzLayer } from "@audit/application/authz"
import { Layer } from "effect"
import { AiConfigStoreLive } from "./ai/config.ts"
import { AiConversationStoreLive } from "./ai/conversations.ts"
import { AiIndexStoreLive } from "./ai/index-store.ts"
import { AiProposalStoreLive } from "./ai/proposals.ts"
import { AiReadsLive } from "./ai/reads.ts"
import { VaultImportStoreLive } from "./vault.ts"
import { AiUpkeepStoreLive } from "./ai/upkeep.ts"
import { AiUsageStoreLive } from "./ai/usage.ts"
import { AccessStoreLive } from "./authz.ts"
import { DocsReadsLive, DocsStoreLive } from "./docs.ts"
import { EntityStoreLive } from "./entities.ts"
import { GraphReadsLive } from "./graph.ts"
import { FileReadsLive, FileStoreLive } from "./files.ts"
import { IdempotencyStoreLive } from "./idempotency.ts"
import { NotificationReadsLive, NotificationStoreLive } from "./notifications.ts"
import { PeopleReadsLive, PeopleStoreLive } from "./people.ts"
import { ProjectReadsLive, ProjectStoreLive } from "./projects.ts"
import { IdentityReadsLive, IdentityStoreLive } from "./identity.ts"
import { RealtimeReadsLive } from "./realtime.ts"
import { ReferenceStoreLive } from "./references.ts"
import { TrailStoreLive } from "./trail.ts"
import { TransactionsLive } from "./transactions.ts"
import { ChannelStoreLive, MessageStoreLive } from "./chat/store.ts"
import { ChatReadsLive } from "./chat/reads.ts"
import { CalendarReadsLive, CalendarStoreLive } from "./calendar.ts"
import { TaskReadsLive } from "./tasks/reads.ts"
import { TaskStoreLive } from "./tasks/store.ts"
import { DevReadsLive } from "./dev.ts"
import { AdminStoreLive, AdminReadsLive } from "./admin.ts"
import { SearchStoreLive, SearchReadsLive } from "./search.ts"
import { TagStoreLive } from "./tags.ts"

export const PersistenceLive = Layer.mergeAll(
  TransactionsLive,
  Layer.provideMerge(authzLayer, AccessStoreLive),
  EntityStoreLive,
  IdempotencyStoreLive,
  ReferenceStoreLive,
  GraphReadsLive,
  TrailStoreLive,
  NotificationStoreLive,
  NotificationReadsLive,
  FileStoreLive,
  FileReadsLive,
  PeopleStoreLive,
  PeopleReadsLive,
  ProjectReadsLive,
  ProjectStoreLive,
  DocsStoreLive,
  DocsReadsLive,
  ChannelStoreLive,
  MessageStoreLive,
  ChatReadsLive,
  IdentityStoreLive,
  IdentityReadsLive,
  RealtimeReadsLive,
  CalendarStoreLive,
  CalendarReadsLive,
  TaskStoreLive,
  TaskReadsLive,
  SearchStoreLive,
  SearchReadsLive,
  TagStoreLive,
  AdminStoreLive,
  AdminReadsLive,
  DevReadsLive,
  AiConfigStoreLive,
  AiUsageStoreLive,
  AiConversationStoreLive,
  AiProposalStoreLive,
  AiIndexStoreLive,
  AiUpkeepStoreLive,
  AiReadsLive,
  VaultImportStoreLive,
)
