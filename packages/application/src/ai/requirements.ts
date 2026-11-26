/** Services a tool may need. Provided by the assistant turn and the job runner. */
import type { PersistencePorts } from "../services.ts"
import type { Authz } from "../authz.ts"
import type { EventBus } from "../shared/event-bus.ts"
import type { IdGenerator } from "../shared/ids.ts"
import type { CurrentActor } from "@audit/domain/actor"
import type { Db } from "@audit/infrastructure/database"
import type { Jobs } from "../shared/jobs.ts"
import type { SqlClient } from "effect/sql"
import type { AiModels } from "./models.ts"
import type { Secrets } from "../shared/secrets.ts"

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
  | PersistencePorts
