/** Services a tool may need. Provided by the assistant turn and the job runner. */
import type { Authz } from "../authz.ts"
import type { EventBus } from "../shared/event-bus.ts"
import type { CurrentActor } from "@audit/domain/actor"
import type { Db } from "@audit/infrastructure/database"
import type { Jobs } from "@audit/application/shared/jobs"
import type { SqlClient } from "effect/sql"
import type { AiModels } from "./models.ts"
import type { Secrets } from "@audit/application/shared/secrets"

export type ToolRequirements =
  | AiModels
  | Secrets
  | Db
  | Authz
  | CurrentActor
  | Jobs
  | EventBus
  | SqlClient.SqlClient
