import type { AiModels } from "@audit/application/ai/models"
import type { AiProviderGateway } from "@audit/application/ai/ports"
import type { Authz } from "@audit/application/authz"
import type { IdempotencyStore } from "@audit/application/command"
import type { EntityStore } from "@audit/application/entities"
import type { ReferenceStore } from "@audit/application/references"
import type { Transactions } from "@audit/application/shared/transactions"
import type { TrailStore } from "@audit/application/trail"
import type { EventBus } from "@audit/application/shared/event-bus"
import type { IdGenerator } from "@audit/application/shared/ids"
import type { Mailer } from "@audit/application/notifications/mail"
import type { PushTransport } from "@audit/application/notifications/push"
import type { BlobStore } from "@audit/application/shared/blob-store"
import type { MediaProcessor } from "@audit/application/files/ports"
import type { AppConfig } from "@audit/application/shared/config"
import type { Secrets } from "@audit/application/shared/secrets"
import type { Db } from "@audit/infrastructure/database"
import type { Jobs } from "@audit/application/shared/jobs"
import type { HttpClient } from "effect/http/HttpClient"
import type { SqlClient } from "effect/sql"
import type { RateLimiter } from "@audit/application/shared/rate-limiter"
import type { PasswordHasher } from "@audit/application/identity/ports"
import type { Sessions } from "@audit/application/identity/sessions"
import type { SetupToken } from "@audit/application/identity/setup-token"

/** What the HTTP handlers may require; the server runtime provides all of it. */
export type ServerServices =
  | Db
  | SqlClient.SqlClient
  | Authz
  | Transactions
  | IdempotencyStore
  | EntityStore
  | ReferenceStore
  | TrailStore
  | EventBus
  | IdGenerator
  | AppConfig
  | PushTransport
  | Mailer
  | Secrets
  | AiModels
  | AiProviderGateway
  | HttpClient
  | Jobs
  | BlobStore
  | MediaProcessor
  | PasswordHasher
  | Sessions
  | RateLimiter
  | SetupToken
