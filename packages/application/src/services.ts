import type {
  AiConfigStore,
  AiConversationStore,
  AiIndexStore,
  AiProposalStore,
  AiReads,
  AiUpkeepStore,
  AiUsageStore,
} from "./ai/ports.ts"
import type { IdempotencyStore } from "./command.ts"
import type { DocsReads, DocsStore } from "./docs/ports.ts"
import type { EntityStore } from "./entities.ts"
import type { FileReads, FileStore } from "./files/ports.ts"
import type { NotificationReads, NotificationStore } from "./notifications/ports.ts"
import type { PeopleReads, PeopleStore } from "./people/ports.ts"
import type { ProjectReads, ProjectStore } from "./projects/ports.ts"
import type { IdentityReads, IdentityStore } from "./identity/ports.ts"
import type { RealtimeReads } from "./realtime/ports.ts"
import type { ReferenceStore } from "./references.ts"
import type { Transactions } from "./shared/transactions.ts"
import type { TrailStore } from "./trail.ts"
import type { ChannelStore, ChatReads, MessageStore } from "./chat/ports.ts"
import type { CalendarReads, CalendarStore } from "./calendar/ports.ts"
import type { TaskReads, TaskStore } from "./tasks/ports.ts"
import type { DevReads } from "./dev/ports.ts"
import type { AdminStore, AdminReads } from "./admin/ports.ts"
import type { SearchStore, SearchReads } from "./search/ports.ts"

/** Every persistence port; `@audit/infrastructure/persistence`'s `PersistenceLive` provides them. */
export type PersistencePorts =
  | Transactions
  | IdempotencyStore
  | TrailStore
  | EntityStore
  | ReferenceStore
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
