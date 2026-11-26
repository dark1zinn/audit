/**
 * Ports for reaching AI providers outside the model calls themselves.
 */
import type { ProviderConfig } from "@audit/domain/ai/provider"
import type { ConnectionTestResult } from "@audit/domain/ai/schema"
import type { ValidationError } from "@audit/domain/errors"
import { Context, type Effect } from "effect"

export interface AiProviderGatewayShape {
  /**
   * One short chat call through the provider. The outcome is a value, never a failure, so the
   * admin page can show why a provider is unreachable.
   */
  readonly testConnection: (config: ProviderConfig) => Effect.Effect<ConnectionTestResult>
  /** Rejects a base URL the outbound endpoint policy refuses; the message is shown to the admin. */
  readonly validateBaseUrl: (raw: string) => Effect.Effect<void, ValidationError>
}

export class AiProviderGateway extends Context.Service<AiProviderGateway, AiProviderGatewayShape>()(
  "@audit/application/AiProviderGateway",
) {}
