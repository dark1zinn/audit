import type { Sessions } from "@audit/application/identity/sessions"
import type { SetupToken } from "@audit/application/identity/setup-token"
import type { Presence } from "@audit/application/realtime/presence"
import type { Realtime } from "@audit/application/realtime/realtime"
import type { ApplicationServices } from "@audit/application/services"
import type { RateLimiter } from "@audit/application/shared/rate-limiter"

/** What the HTTP and RPC handlers may require; the server runtime provides all of it. */
export type ServerServices =
  | ApplicationServices
  | Sessions
  | RateLimiter
  | SetupToken
  | Presence
  | Realtime
