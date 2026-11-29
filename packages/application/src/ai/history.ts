/**
 * Stored conversation history as the current person may still see it. Tool results keep what a
 * read tool returned (doc text, task details, search hits); when the person later loses access to
 * an item a result was about, that result is redacted wherever the history is read back: in the
 * conversation view and in the prompt replayed to the model.
 */
import { EntityId } from "@audit/domain/ids"
import { Effect, Schema } from "effect"
import { Authz } from "../authz.ts"
import type { StoredMessage } from "./ports.ts"
import { findTool } from "./tools.ts"

/** The stored part fields read here (the parts are `AiPartRow`s, see `assistant.ts`). */
type StoredPart =
  | { readonly type: "tool-call"; readonly callId: string; readonly input: unknown }
  | {
      readonly type: "tool-result"
      readonly callId: string
      readonly name: string
      readonly output: unknown
    }
  | { readonly type: "text" | "proposal" }

/** What a redacted tool result holds instead of its output. */
export const REDACTED_OUTPUT = {
  redacted: "This result is hidden because you no longer have access to an item it was about.",
} as const

const isEntityId = Schema.is(EntityId)

const isFailure = (output: unknown) =>
  typeof output === "object" && output !== null && "error" in output

/**
 * The stored rows, with each read-tool result about an entity the current actor cannot read
 * replaced by `REDACTED_OUTPUT`. A result's subjects come from its tool (`subjects`), applied to
 * the call's stored input and the result's stored output.
 */
export const visibleHistory = (rows: ReadonlyArray<StoredMessage>) =>
  Effect.gen(function* () {
    const authz = yield* Authz
    const inputs = new Map<string, unknown>()
    for (const row of rows) {
      for (const part of row.parts as ReadonlyArray<StoredPart>) {
        if (part.type === "tool-call") inputs.set(part.callId, part.input)
      }
    }
    const readable = new Map<EntityId, boolean>()
    const canRead = (id: EntityId) =>
      Effect.gen(function* () {
        const known = readable.get(id)
        if (known !== undefined) return known
        const allowed = yield* authz.can("entity.read", id)
        readable.set(id, allowed)
        return allowed
      })
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        if (row.role !== "tool") return row
        const parts = yield* Effect.forEach(row.parts as ReadonlyArray<StoredPart>, (part) =>
          Effect.gen(function* () {
            if (part.type !== "tool-result" || isFailure(part.output)) return part
            const tool = findTool(part.name)
            if (tool === undefined || tool.kind !== "read") return part
            const subjects = tool.subjects(inputs.get(part.callId), part.output).filter(isEntityId)
            for (const id of subjects) {
              if (!(yield* canRead(id))) return { ...part, output: REDACTED_OUTPUT }
            }
            return part
          }),
        )
        return { ...row, parts }
      }),
    )
  })
