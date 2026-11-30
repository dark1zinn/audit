import type { JobDefinition } from "./shared/jobs.ts"
import { softDeleteRetentionJob, trailRetentionJob } from "./admin/retention.ts"
import { aiDigestJob } from "./ai/digest.ts"
import { docUpkeepJob } from "./ai/doc-upkeep.ts"
import { aiProposalExpireJob } from "./ai/proposals.ts"
import { vaultImportJob } from "./vault/import.ts"
import { reembedJob } from "./ai/reembed.ts"
import { aiRetentionJob } from "./ai/retention.ts"
import { embeddingSyncJob } from "./ai/sync.ts"
import { calendarReminderJob } from "./calendar/reminders.ts"
import { purgeMessagesJob } from "./chat/retention.ts"
import { docsCompactJob } from "./docs/compaction.ts"
import { docFreshnessJob } from "./docs/freshness.ts"
import { orphanCleanupJob } from "./files/cleanup.ts"
import { inviteMailJob } from "./notifications/account-mail.ts"
import { deliverJobs } from "./notifications/notify.ts"
import { boardRebalance, boardsRebalanceJob } from "./projects/rebalance.ts"
import { reindexJob } from "./search/reindex.ts"
import { dueSoonJob, overdueJob } from "./tasks/reminders.ts"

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
  deliverJobs.email,
  deliverJobs.push,
  inviteMailJob,
  embeddingSyncJob,
  reembedJob,
  aiDigestJob,
  docUpkeepJob,
  aiRetentionJob,
  aiProposalExpireJob,
  vaultImportJob,
]
