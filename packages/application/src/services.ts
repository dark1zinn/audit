import type { PasswordBreaches } from "./admin/passwords.ts"
import type { AdminReads, AdminStore } from "./admin/ports.ts"
import type { AiModels } from "./ai/models.ts"
import type {
  AiConfigStore,
  AiConversationStore,
  AiIndexStore,
  AiProposalStore,
  AiProviderGateway,
  AiReads,
  AiUpkeepStore,
  AiUsageStore,
} from "./ai/ports.ts"
import type { Authz } from "./authz.ts"
import type { CalendarReads, CalendarStore } from "./calendar/ports.ts"
import type { ChannelStore, ChatReads, MessageStore } from "./chat/ports.ts"
import type { IdempotencyStore } from "./command.ts"
import type { DevReads } from "./dev/ports.ts"
import type { DocsReads, DocsStore } from "./docs/ports.ts"
import type { EntityStore } from "./entities.ts"
import type { FileReads, FileStore, MediaProcessor } from "./files/ports.ts"
import type { AuthCipher, IdentityReads, IdentityStore, PasswordHasher } from "./identity/ports.ts"
import type { Mailer } from "./notifications/mail.ts"
import type { NotificationReads, NotificationStore } from "./notifications/ports.ts"
import type { GraphReads } from "./graph/ports.ts"
import type { PushTransport } from "./notifications/push.ts"
import type { PeopleReads, PeopleStore } from "./people/ports.ts"
import type { ProjectReads, ProjectStore } from "./projects/ports.ts"
import type { RealtimeReads } from "./realtime/ports.ts"
import type { ReferenceStore } from "./references.ts"
import type { SearchReads, SearchStore } from "./search/ports.ts"
import type { BlobStore } from "./shared/blob-store.ts"
import type { AppConfig } from "./shared/config.ts"
import type { EventBus } from "./shared/event-bus.ts"
import type { IdGenerator } from "./shared/ids.ts"
import type { Jobs } from "./shared/jobs.ts"
import type { Secrets } from "./shared/secrets.ts"
import type { Transactions } from "./shared/transactions.ts"
import type { TagStore } from "./tags/ports.ts"
import type { TaskReads, TaskStore } from "./tasks/ports.ts"
import type { TrailStore } from "./trail.ts"
import type { VaultArchive, VaultImportStore } from "./vault/ports.ts"

/** Every persistence port; the Postgres adapters' `PersistenceLive` provides them. */
export type PersistencePorts =
  | Transactions
  | IdempotencyStore
  | TrailStore
  | EntityStore
  | ReferenceStore
  | GraphReads
  | NotificationStore
  | NotificationReads
  | FileStore
  | FileReads
  | PeopleStore
  | PeopleReads
  | ProjectReads
  | ProjectStore
  | DocsStore
  | DocsReads
  | ChannelStore
  | MessageStore
  | ChatReads
  | IdentityStore
  | IdentityReads
  | RealtimeReads
  | CalendarStore
  | CalendarReads
  | TaskStore
  | TaskReads
  | SearchStore
  | SearchReads
  | TagStore
  | AdminStore
  | AdminReads
  | DevReads
  | AiConfigStore
  | AiUsageStore
  | AiConversationStore
  | AiProposalStore
  | AiIndexStore
  | AiUpkeepStore
  | AiReads
  | VaultImportStore

/**
 * Every port the use cases may require. Entry points provide all of it from infrastructure
 * adapters; the transport layers add their own session, rate-limit and realtime services on top.
 */
export type ApplicationServices =
  | PersistencePorts
  | Authz
  | EventBus
  | IdGenerator
  | AppConfig
  | Secrets
  | Jobs
  | BlobStore
  | MediaProcessor
  | VaultArchive
  | Mailer
  | PushTransport
  | AiModels
  | AiProviderGateway
  | PasswordHasher
  | AuthCipher
  | PasswordBreaches
