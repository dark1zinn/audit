import type { Authz } from "@audit/application/authz"
import type { EventBus } from "@audit/application/event-bus"
import type { AiModels } from "@audit/application/ai/models"
import type { Secrets } from "@audit/infrastructure/crypto"
import { reembedAll, reembedJob } from "@audit/application/ai/reembed"
import { startEmbeddingIndexer } from "@audit/application/ai/indexing"
import { embeddingSyncJob, syncEntity } from "@audit/application/ai/sync"
import { aiRetentionJob, purgeAiConversations } from "@audit/application/ai/retention"
import { aiProposalExpireJob, expireProposals } from "@audit/application/ai/proposals"
import { AI_DIGEST_CRON, aiDigestJob, runAiDigests } from "@audit/application/ai/digest"
import { docUpkeep, docUpkeepJob, startDocUpkeepIndexer } from "@audit/application/ai/doc-upkeep"
import { docFreshness, docFreshnessJob } from "@audit/application/docs/freshness"
import {
  compactDocs,
  DOC_COMPACTION_CRON,
  docsCompactJob,
} from "@audit/application/docs/compaction"
import { LiveDocuments } from "@audit/application/docs/live-documents"
import { purgeMessages, purgeMessagesJob } from "@audit/application/chat/retention"
import {
  purgeSoftDeleted,
  purgeTrail,
  softDeleteRetentionJob,
  trailRetentionJob,
} from "@audit/application/admin/retention"
import { orphanCleanupJob, cleanupOrphanedFiles } from "@audit/application/files/cleanup"
import {
  boardRebalance,
  boardsRebalanceJob,
  rebalanceAllBoards,
  rebalanceBoard,
} from "@audit/application/projects/rebalance"
import { reindexJob, reindexSearch } from "@audit/application/search/reindex"
import {
  dueSoonJob,
  overdueJob,
  remindDueSoon,
  remindOverdue,
} from "@audit/application/tasks/reminders"
import { calendarReminder, calendarReminderJob } from "@audit/application/calendar/reminders"
import { deliverNotification } from "@audit/application/notifications/deliver"
import { deliverJob } from "@audit/application/notifications/notify"
import { inviteMailJob, sendInviteEmail } from "@audit/application/notifications/account-mail"
import type { Mailer } from "@audit/application/notifications/mail"
import type { PushTransport } from "@audit/application/notifications/push"
import { CurrentActor } from "@audit/domain/actor"
import type { BlobStore } from "@audit/infrastructure/blob-store"
import type { Db } from "@audit/infrastructure/database"
import { Jobs, type JobDefinition } from "@audit/infrastructure/jobs"
import { Effect, Layer } from "effect"
import type { SqlClient } from "effect/sql"

/** Every background job; queues are created at start. Features add their definitions here. */
export const jobDefinitions: ReadonlyArray<JobDefinition> = [
  boardRebalance,
  boardsRebalanceJob,
  reindexJob,
  dueSoonJob,
  overdueJob,
  docFreshnessJob,
  docsCompactJob,
  orphanCleanupJob,
  purgeMessagesJob,
  calendarReminderJob,
  trailRetentionJob,
  softDeleteRetentionJob,
  deliverJob,
  inviteMailJob,
  embeddingSyncJob,
  reembedJob,
  aiDigestJob,
  docUpkeepJob,
  aiRetentionJob,
  aiProposalExpireJob,
]

/** Reminders run hourly, on the hour, in UTC. */
const REMINDER_CRON = "0 * * * *"
/** Orphan file cleanup runs daily at 03:00 UTC. */
const FILE_CLEANUP_CRON = "0 3 * * *"
/** Message retention runs daily at 03:30 UTC, after file cleanup. */
const MESSAGE_RETENTION_CRON = "30 3 * * *"
/** Doc review reminders run daily at 06:00 UTC. */
const DOC_FRESHNESS_CRON = "0 6 * * *"
/** Trail retention runs daily at 04:00 UTC, after the other nightly jobs. */
const TRAIL_RETENTION_CRON = "0 4 * * *"
/** Soft-deleted entity purge runs daily at 04:30 UTC. */
const SOFT_DELETE_RETENTION_CRON = "30 4 * * *"
/** AI conversation retention runs daily at 05:00 UTC. */
const AI_RETENTION_CRON = "0 5 * * *"
/** Pending AI proposals are expired hourly; each has a 24 h window. */
const AI_PROPOSAL_EXPIRE_CRON = "0 * * * *"

const asSystem = Effect.provideService(CurrentActor, {
  _tag: "system",
  reason: "reminders",
} as const)

/** Registers every worker and the reminder schedule once the job queue is running. */
export const jobWorkersLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const jobs = yield* Jobs
    const context = yield* Effect.context<
      | Db
      | SqlClient.SqlClient
      | Authz
      | EventBus
      | BlobStore
      | Jobs
      | PushTransport
      | Mailer
      | Secrets
      | AiModels
    >()
    const liveDocuments = yield* LiveDocuments
    yield* jobs.work(boardRebalance, ({ boardId }) =>
      rebalanceBoard(boardId).pipe(Effect.provide(context)),
    )
    yield* jobs.work(boardsRebalanceJob, () =>
      rebalanceAllBoards.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(reindexJob, () =>
      reindexSearch.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(dueSoonJob, () =>
      remindDueSoon.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(overdueJob, () =>
      remindOverdue.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(orphanCleanupJob, () =>
      cleanupOrphanedFiles.pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(purgeMessagesJob, () =>
      purgeMessages.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(docFreshnessJob, () =>
      docFreshness.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(docsCompactJob, (data) =>
      compactDocs
        .execute(data)
        .pipe(
          asSystem,
          Effect.provide(context),
          Effect.provideService(LiveDocuments, liveDocuments),
        ),
    )
    yield* jobs.work(calendarReminderJob, (data) =>
      calendarReminder.execute(data).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(deliverJob, (data) =>
      deliverNotification(data).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(inviteMailJob, (data) => sendInviteEmail(data).pipe(Effect.provide(context)))
    yield* jobs.work(trailRetentionJob, () =>
      purgeTrail.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(softDeleteRetentionJob, () =>
      purgeSoftDeleted.pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(embeddingSyncJob, (data) =>
      syncEntity(data.entityId).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(reembedJob, () =>
      reembedAll.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* startEmbeddingIndexer
    yield* startDocUpkeepIndexer
    yield* jobs.work(aiRetentionJob, () =>
      purgeAiConversations.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(docUpkeepJob, ({ docId }) =>
      docUpkeep.execute({ docId }).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.work(aiProposalExpireJob, () =>
      expireProposals().pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.schedule(aiProposalExpireJob, AI_PROPOSAL_EXPIRE_CRON, {})
    yield* jobs.work(aiDigestJob, () =>
      runAiDigests.execute({}).pipe(asSystem, Effect.provide(context)),
    )
    yield* jobs.schedule(aiDigestJob, AI_DIGEST_CRON, {})
    yield* jobs.schedule(dueSoonJob, REMINDER_CRON, {})
    yield* jobs.schedule(overdueJob, REMINDER_CRON, {})
    yield* jobs.schedule(orphanCleanupJob, FILE_CLEANUP_CRON, {})
    yield* jobs.schedule(purgeMessagesJob, MESSAGE_RETENTION_CRON, {})
    yield* jobs.schedule(docFreshnessJob, DOC_FRESHNESS_CRON, {})
    yield* jobs.schedule(docsCompactJob, DOC_COMPACTION_CRON, {})
    yield* jobs.schedule(trailRetentionJob, TRAIL_RETENTION_CRON, {})
    yield* jobs.schedule(softDeleteRetentionJob, SOFT_DELETE_RETENTION_CRON, {})
    yield* jobs.schedule(aiRetentionJob, AI_RETENTION_CRON, {})
  }),
)
