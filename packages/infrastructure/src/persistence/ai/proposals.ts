/**
 * Write proposals the assistant made and their decisions.
 */
import { AiProposalStore } from "@audit/application/ai/ports"
import { aiProposals } from "@audit/db/schema"
import { and, desc, eq, lt } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Db } from "../../database.ts"

export const AiProposalStoreLive = Layer.effect(
  AiProposalStore,
  Effect.gen(function* () {
    const db = yield* Db
    return AiProposalStore.of({
      insertProposal: (proposal) =>
        db
          .insert(aiProposals)
          .values({
            id: proposal.id,
            userId: proposal.userId,
            conversationId: proposal.conversationId,
            command: proposal.command,
            input: proposal.input,
            preview: proposal.preview,
            status: proposal.status,
            expiresAt: proposal.expiresAt,
          })
          .pipe(Effect.asVoid, Effect.orDie),
      findProposal: (proposalId) =>
        db
          .select()
          .from(aiProposals)
          .where(eq(aiProposals.id, proposalId))
          .limit(1)
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),
      findOwnProposal: (userId, proposalId) =>
        db
          .select()
          .from(aiProposals)
          .where(and(eq(aiProposals.id, proposalId), eq(aiProposals.userId, userId)))
          .limit(1)
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),
      lockOwnProposal: (userId, proposalId) =>
        db
          .select()
          .from(aiProposals)
          .where(and(eq(aiProposals.id, proposalId), eq(aiProposals.userId, userId)))
          .for("update")
          .pipe(
            Effect.map(([row]) => row),
            Effect.orDie,
          ),
      decideProposal: (proposalId, status, result) =>
        db
          .update(aiProposals)
          .set({ status, result, decidedAt: new Date() })
          .where(eq(aiProposals.id, proposalId))
          .pipe(Effect.asVoid, Effect.orDie),
      expirePendingProposals: (now) =>
        db
          .update(aiProposals)
          .set({ status: "expired", decidedAt: now })
          .where(and(eq(aiProposals.status, "pending"), lt(aiProposals.expiresAt, now)))
          .pipe(Effect.asVoid, Effect.orDie),
      listProposals: (userId, conversationId, limit) =>
        db
          .select()
          .from(aiProposals)
          .where(
            conversationId === null
              ? eq(aiProposals.userId, userId)
              : and(eq(aiProposals.userId, userId), eq(aiProposals.conversationId, conversationId)),
          )
          .orderBy(desc(aiProposals.createdAt))
          .limit(limit)
          .pipe(Effect.orDie),
    })
  }),
)
