/** Services a tool may need. Provided by the assistant turn and the job runner. */
import type { Authz } from "../authz.ts"
import type { EventBus } from "../shared/event-bus.ts"
import type { IdGenerator } from "../shared/ids.ts"
import type { CurrentActor } from "@audit/domain/actor"
import type { Db } from "@audit/infrastructure/database"
import type { Jobs } from "../shared/jobs.ts"
import type { SqlClient } from "effect/sql"
import type { AiModels } from "./models.ts"
import type { Secrets } from "../shared/secrets.ts"
import type { IdempotencyStore } from "../command.ts"
import type { EntityStore } from "../entities.ts"
import type { ReferenceStore } from "../references.ts"
import type { Transactions } from "../shared/transactions.ts"
import type { TrailStore } from "../trail.ts"

export type ToolRequirements =
  | AiModels
  | Secrets
  | Db
  | Authz
  | CurrentActor
  | Jobs
  | EventBus
  | IdGenerator
  | SqlClient.SqlClient
  | Transactions
  | IdempotencyStore
  | TrailStore
  | EntityStore
  | ReferenceStore
