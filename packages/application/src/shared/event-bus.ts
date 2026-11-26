/**
 * Publication of domain events after commit.
 */
import type { DomainEvent } from "@audit/domain/events"
import { Context, type Effect, type Scope, type Stream } from "effect"

export interface EventBusShape {
  readonly publish: (events: ReadonlyArray<DomainEvent>) => Effect.Effect<void>
  /** Events published after subscription; lagging subscribers drop the oldest events. */
  readonly subscribe: Effect.Effect<Stream.Stream<DomainEvent>, never, Scope.Scope>
}

export class EventBus extends Context.Service<EventBus, EventBusShape>()(
  "@audit/application/EventBus",
) {}
