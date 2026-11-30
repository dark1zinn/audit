/**
 * Write proposals. The assistant never writes directly: a write tool stores the command and its
 * input as a proposal, and it runs only when the user approves it. Approval runs the command as the
 * user, so permissions are checked again at approval time. Auto-approved low-risk tools run at once
 * as the AI actor on behalf of the user.
 */
import { actorUserId, CurrentActor } from "@audit/domain/actor"
import { AiProposal } from "@audit/domain/ai/schema"
import { Conflict, Forbidden, NotFound } from "@audit/domain/errors"
import { type AiConversationId, EntityId, type UserId } from "@audit/domain/ids"
import { defineJob } from "../shared/jobs.ts"
import { Effect, Schema } from "effect"
import * as Command from "../command.ts"
import { notify } from "../notifications/notify.ts"
import { record } from "../trail.ts"
import { Authz } from "../authz.ts"
import { AiConversationStore, AiProposalStore, type ProposalRecord } from "./ports.ts"
import { proposalCommands } from "./proposal-commands.ts"
import { requireAiAccess } from "./guard.ts"

export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000

export interface ProposalPreview {
  readonly summary: string
  readonly fields: ReadonlyArray<{ readonly label: string; readonly value: string }>
  readonly diff?: { readonly before: string; readonly after: string }
}

/** Built by a write tool; `input` is already encoded as JSON for storage. */
export interface ProposalRequest {
  readonly tool: string
  readonly command: string
  readonly input: unknown
  readonly preview: ProposalPreview
  /** The entity the change is about (a task, column, channel, ...). */
  readonly target: string
  readonly autoApprovable: boolean
  readonly conversationId: AiConversationId
}

/** What a write tool builds; `submitProposal` adds the tool name, risk level and conversation. */
export type ProposalDraft = Omit<ProposalRequest, "tool" | "autoApprovable" | "conversationId">

const ProposalId = Schema.String

/** The person the current actor acts for, with their role; forbidden for the system. */
const actingPerson = (action: string) =>
  Effect.gen(function* () {
    const actor = yield* CurrentActor
    const userId = actorUserId(actor)
    if (userId === null || actor._tag === "system") {
      return yield* new Forbidden({ action, message: "Only people can do this" })
    }
    return { _tag: "user", userId, role: actor.role } as const
  })

const actingUser = (action: string) => Effect.map(actingPerson(action), (actor) => actor.userId)

/** Runs a stored proposal's command in the current actor's context. */
export const runStored = (row: { readonly command: string; readonly input: unknown }) => {
  const entry = proposalCommands.find((item) => item.name === row.command)
  return entry === undefined
    ? Effect.die(`unknown proposal command ${row.command}`)
    : entry.run(row.input)
}

const setStatus = (
  proposalId: string,
  status: "approved" | "failed" | "rejected",
  result: unknown,
) =>
  Effect.gen(function* () {
    const store = yield* AiProposalStore
    yield* store.decideProposal(proposalId, status, result)
  })

const autoApprovedFor = (userId: UserId, tool: string) =>
  Effect.gen(function* () {
    const store = yield* AiConversationStore
    const tools = yield* store.findAutoApproveTools(userId)
    return tools !== undefined && tools.includes(tool)
  })

/** The outcome of running a command: approved with its result, or failed with the reason. */
const execute = (row: { readonly command: string; readonly input: unknown }) =>
  runStored(row).pipe(
    Effect.match({
      onSuccess: (value) => ({ status: "approved" as const, result: value }),
      onFailure: (error) => ({
        status: "failed" as const,
        result: { error: error instanceof Error ? error.message : String(error) },
      }),
    }),
  )

const ProposalPreviewSchema = Schema.Struct({
  summary: Schema.String,
  fields: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  diff: Schema.optionalKey(Schema.Struct({ before: Schema.String, after: Schema.String })),
})

const ProposalRequestSchema = Schema.Struct({
  tool: Schema.String,
  command: Schema.String,
  input: Schema.Unknown,
  preview: ProposalPreviewSchema,
  target: Schema.String,
  autoApprovable: Schema.Boolean,
  conversationId: Schema.String,
})

const ProposalOutcome = Schema.Struct({
  proposalId: Schema.String,
  status: Schema.Literals(["pending", "approved", "failed"]),
  result: Schema.Unknown,
})

/**
 * Stores a proposal in its own audited transaction. Auto-approved low-risk tools run the target
 * command at once (as the AI on behalf of the user, in a nested transaction); otherwise the user is
 * notified and the command runs only on approval.
 */
export const proposeChange = Command.make("ai.propose", {
  input: ProposalRequestSchema,
  output: ProposalOutcome,
  // Proposing changes nothing; the target command authorizes when it runs.
  authorize: () => Effect.void,
  run: (request) =>
    Effect.gen(function* () {
      const store = yield* AiProposalStore
      const userId = yield* actingUser("ai.propose")
      const id = crypto.randomUUID()
      const target = Schema.decodeUnknownSync(EntityId)(request.target)
      yield* store.insertProposal({
        id,
        userId,
        conversationId: request.conversationId as AiConversationId,
        command: request.command,
        input: request.input,
        preview: request.preview,
        status: "pending",
        expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS),
      })
      yield* record({
        action: "ai.proposal_created",
        entityId: target,
        details: { aiProposalId: id, command: request.command },
      })
      if (request.autoApprovable && (yield* autoApprovedFor(userId, request.tool))) {
        const outcome = yield* execute(request)
        yield* setStatus(id, outcome.status, outcome.result)
        yield* record({
          action: "ai.proposal_auto_approved",
          entityId: target,
          details: { aiProposalId: id, command: request.command, outcome: outcome.status },
        })
        return { proposalId: id, status: outcome.status, result: outcome.result }
      }
      yield* notify({
        userId,
        kind: "ai_proposal",
        entityId: target,
        projectId: null,
        actorId: null,
        payload: { proposalId: id, summary: request.preview.summary },
        groupKey: `ai_proposal:${id}`,
      })
      return { proposalId: id, status: "pending" as const, result: null }
    }),
})

/** The input fields naming docs whose text a stored proposal shows, by command. */
const SHOWN_DOCS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "doc.edit.apply": ["docId"],
  "doc.upkeep.apply": ["docId"],
  // The preview quotes the source's text and names the target.
  "doc.mention.link": ["docId", "sourceId"],
}

/**
 * Whether the caller may still see a proposal. A doc edit holds the doc's text, and a mention link
 * quotes its source and names its target, so each is hidden once the caller can no longer read
 * one of those docs.
 */
const stillVisible = (row: ProposalRecord) =>
  Effect.gen(function* () {
    const fields = SHOWN_DOCS[row.command]
    if (fields === undefined) return true
    const authz = yield* Authz
    for (const field of fields) {
      const id =
        typeof row.input === "object" && row.input !== null
          ? Reflect.get(row.input, field)
          : undefined
      if (typeof id !== "string" || !(yield* authz.can("doc.read", id as EntityId))) return false
    }
    return true
  })

const ownProposal = (proposalId: string, action: string) =>
  Effect.gen(function* () {
    const store = yield* AiProposalStore
    const userId = yield* actingUser(action)
    const row = yield* store.findOwnProposal(userId, proposalId)
    if (row === undefined || !(yield* stillVisible(row)))
      return yield* new NotFound({ entity: "ai_proposal", id: proposalId })
    return row
  })

/**
 * Locks the caller's proposal for the rest of the transaction and checks it is still pending, so
 * concurrent approvals and rejections decide it exactly once: the later one waits, then sees the
 * decision and fails with `Conflict`.
 */
const lockPending = (proposalId: string, action: string) =>
  Effect.gen(function* () {
    const store = yield* AiProposalStore
    const userId = yield* actingUser(action)
    const row = yield* store.lockOwnProposal(userId, proposalId)
    if (row === undefined) return yield* new NotFound({ entity: "ai_proposal", id: proposalId })
    if (row.status !== "pending") {
      return yield* new Conflict({ message: `Proposal is ${row.status}` })
    }
    if (row.expiresAt.getTime() <= Date.now()) {
      return yield* new Conflict({ message: "Proposal expired" })
    }
    return row
  })

const reload = (proposalId: string) =>
  Effect.gen(function* () {
    const store = yield* AiProposalStore
    const row = yield* store.findProposal(proposalId)
    if (row === undefined) return yield* new NotFound({ entity: "ai_proposal", id: proposalId })
    return Schema.decodeUnknownSync(AiProposal)(row)
  })

/**
 * Approves a pending proposal. The stored command runs as the approving user, so its own
 * permission checks decide. If they fail, the error reaches the caller and the transaction rolls
 * back: nothing is written and the proposal stays pending.
 */
export const approveProposal = Command.make("ai.proposal.approve", {
  input: Schema.Struct({ proposalId: ProposalId }),
  output: AiProposal,
  // AI turned off, or the person's role no longer allowed, since the proposal was made: nothing
  // the AI drafted runs.
  authorize: ({ proposalId }) =>
    Effect.gen(function* () {
      const row = yield* ownProposal(proposalId, "ai.proposal.approve")
      yield* requireAiAccess(row.userId as UserId)
    }),
  run: ({ proposalId }) =>
    Effect.gen(function* () {
      const actor = yield* actingPerson("ai.proposal.approve")
      const row = yield* lockPending(proposalId, "ai.proposal.approve")
      const result = yield* runStored(row).pipe(Effect.provideService(CurrentActor, actor))
      yield* setStatus(proposalId, "approved", result)
      yield* record({
        action: "ai.proposal_approved",
        details: { aiProposalId: proposalId, command: row.command, outcome: "approved" },
      })
      return yield* reload(proposalId)
    }),
})

/** Rejects a pending proposal; nothing runs. */
export const rejectProposal = Command.make("ai.proposal.reject", {
  input: Schema.Struct({ proposalId: ProposalId }),
  output: AiProposal,
  authorize: ({ proposalId }) => ownProposal(proposalId, "ai.proposal.reject").pipe(Effect.asVoid),
  run: ({ proposalId }) =>
    Effect.gen(function* () {
      yield* lockPending(proposalId, "ai.proposal.reject")
      yield* setStatus(proposalId, "rejected", null)
      yield* record({ action: "ai.proposal_rejected", details: { aiProposalId: proposalId } })
      return yield* reload(proposalId)
    }),
})

export const aiProposalExpireJob = defineJob("ai.proposal_expire", Schema.Struct({}))

/** Marks pending proposals past their 24 h window as expired. Runs hourly from the job queue. */
export const expireProposals = () =>
  Effect.gen(function* () {
    const store = yield* AiProposalStore
    yield* store.expirePendingProposals(new Date())
  })

/**
 * The current user's proposals, newest first, optionally for one conversation. Doc edits on docs
 * the user can no longer read are left out.
 */
export const listProposals = (conversationId: AiConversationId | null) =>
  Effect.gen(function* () {
    const store = yield* AiProposalStore
    const userId = yield* actingUser("ai.proposal.list")
    const rows = yield* store.listProposals(userId, conversationId, 100)
    const visible = yield* Effect.filter(rows, stillVisible)
    return visible.map((row) => Schema.decodeUnknownSync(AiProposal)(row))
  })
