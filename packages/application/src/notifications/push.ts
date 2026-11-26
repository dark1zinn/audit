/**
 * Web Push delivery to browser subscriptions.
 */
import { Context, type Effect } from "effect"

export interface PushSubscription {
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
}

/** `delivered`, `gone` (the subscription is dead and must be removed) or `failed` (retry later). */
export type PushOutcome = "delivered" | "gone" | "failed"

export interface PushTransportShape {
  /** The VAPID public key that subscribers pass to `pushManager.subscribe`. */
  readonly publicKey: Effect.Effect<string>
  /** Whether a subscription endpoint may receive a push (https, public host). */
  readonly allowsEndpoint: (endpoint: string) => Effect.Effect<boolean>
  readonly send: (subscription: PushSubscription, message: string) => Effect.Effect<PushOutcome>
}

export class PushTransport extends Context.Service<PushTransport, PushTransportShape>()(
  "@audit/application/PushTransport",
) {}
