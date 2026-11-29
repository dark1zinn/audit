/** Handlers for the `ai` API group. */
import * as aiConversations from "@audit/application/ai/conversations"
import * as aiProposals from "@audit/application/ai/proposals"
import { runAiAction } from "@audit/application/ai/actions"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const aiHandlers: GroupHandlers<"ai", ServerServices> = {
  status: () => aiConversations.aiStatus,
  conversations: () => aiConversations.listConversations,
  createConversation: ({ payload }) => aiConversations.createConversation.execute(payload),
  conversation: ({ params }) => aiConversations.conversationDetail(params.conversationId),
  deleteConversation: ({ params }) =>
    aiConversations.deleteConversation.execute({ conversationId: params.conversationId }),
  chat: ({ params, payload }) =>
    aiConversations.sendChat({ conversationId: params.conversationId, text: payload.text }),
  proposals: () => aiProposals.listProposals(null),
  approveProposal: ({ params }) =>
    aiProposals.approveProposal.execute({ proposalId: params.proposalId }),
  rejectProposal: ({ params }) =>
    aiProposals.rejectProposal.execute({ proposalId: params.proposalId }),
  preferences: () => aiConversations.aiPreferences,
  updatePreferences: ({ payload }) => aiConversations.updatePreferences.execute(payload),
  action: ({ payload }) => runAiAction(payload),
}
