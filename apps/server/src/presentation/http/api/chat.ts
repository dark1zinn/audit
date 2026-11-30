/** Handlers for the `chat` API group. */
import * as chatCommands from "@audit/application/chat/commands"
import * as chatQueries from "@audit/application/chat/queries"
import * as chatThreadDoc from "@audit/application/chat/thread-doc"
import { currentUser } from "@audit/application/current-user"
import { Effect } from "effect"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const chatHandlers: GroupHandlers<"chat", ServerServices> = {
  channels: () => currentUser("chat.read").pipe(Effect.flatMap((me) => chatQueries.sidebar(me))),
  browse: () => currentUser("chat.read").pipe(Effect.flatMap((me) => chatQueries.browse(me))),
  createChannel: ({ payload }) => chatCommands.createChannel.execute(payload),
  channel: ({ params }) =>
    currentUser("chat.read").pipe(
      Effect.flatMap((me) => chatQueries.channelHeader(params.channelId, me)),
    ),
  updateChannel: ({ params, payload }) =>
    chatCommands.updateChannel.execute({ channelId: params.channelId, ...payload }),
  archiveChannel: ({ params }) =>
    chatCommands.archiveChannel.execute({ channelId: params.channelId }),
  unarchiveChannel: ({ params }) =>
    chatCommands.unarchiveChannel.execute({ channelId: params.channelId }),
  joinChannel: ({ params }) => chatCommands.joinChannel.execute({ channelId: params.channelId }),
  leaveChannel: ({ params }) => chatCommands.leaveChannel.execute({ channelId: params.channelId }),
  addMembers: ({ params, payload }) =>
    chatCommands.addMembers
      .execute({ channelId: params.channelId, ...payload })
      .pipe(
        Effect.flatMap(({ channelId }) =>
          currentUser("chat.read").pipe(
            Effect.flatMap((me) => chatQueries.channelHeader(channelId, me)),
          ),
        ),
      ),
  removeMember: ({ params, payload }) =>
    chatCommands.removeMember
      .execute({ channelId: params.channelId, ...payload })
      .pipe(
        Effect.flatMap(({ channelId }) =>
          currentUser("chat.read").pipe(
            Effect.flatMap((me) => chatQueries.channelHeader(channelId, me)),
          ),
        ),
      ),
  setNotify: ({ params, payload }) =>
    chatCommands.setNotify.execute({ channelId: params.channelId, ...payload }),
  markRead: ({ params, payload }) =>
    chatCommands.markRead.execute({ channelId: params.channelId, ...payload }),
  openDm: ({ payload }) => chatCommands.openDm.execute(payload),
  messages: ({ params, query }) =>
    currentUser("chat.read").pipe(
      Effect.flatMap((me) => chatQueries.messagePage(params.channelId, query, me)),
    ),
  postMessage: ({ params, payload }) =>
    chatCommands.postMessage.execute({ channelId: params.channelId, ...payload }),
  editMessage: ({ params, payload }) =>
    chatCommands.editMessage.execute({ messageId: params.messageId, ...payload }),
  deleteMessage: ({ params }) =>
    chatCommands.deleteMessage.execute({ messageId: params.messageId }),
  addReaction: ({ params, payload }) =>
    chatCommands.addReaction.execute({ messageId: params.messageId, ...payload }),
  removeReaction: ({ params, payload }) =>
    chatCommands.removeReaction.execute({ messageId: params.messageId, ...payload }),
  pins: ({ params }) =>
    currentUser("chat.read").pipe(
      Effect.flatMap((me) => chatQueries.pinnedMessages(params.channelId, me)),
    ),
  pin: ({ params }) => chatCommands.pinMessage.execute({ messageId: params.messageId }),
  unpin: ({ params }) => chatCommands.unpinMessage.execute({ messageId: params.messageId }),
  save: ({ params }) => chatCommands.saveMessage.execute({ messageId: params.messageId }),
  unsave: ({ params }) => chatCommands.unsaveMessage.execute({ messageId: params.messageId }),
  messageToTask: ({ params, payload }) =>
    chatCommands.messageToTask.execute({ messageId: params.messageId, ...payload }),
  saved: () => currentUser("chat.read").pipe(Effect.flatMap((me) => chatQueries.saved(me))),
  thread: ({ params, query }) =>
    currentUser("chat.read").pipe(
      Effect.flatMap((me) =>
        chatQueries
          .threadRootOf(params.messageId)
          .pipe(Effect.flatMap((root) => chatQueries.threadView(root, query, me))),
      ),
    ),
  threads: () => currentUser("chat.read").pipe(Effect.flatMap((me) => chatQueries.threads(me))),
  followThread: ({ params }) => chatCommands.followThread.execute({ messageId: params.messageId }),
  unfollowThread: ({ params }) =>
    chatCommands.unfollowThread.execute({ messageId: params.messageId }),
  threadMarkRead: ({ params }) =>
    chatCommands.threadMarkRead.execute({ messageId: params.messageId }),
  threadToDoc: ({ params, payload }) =>
    chatThreadDoc.threadToDoc.execute({ messageId: params.messageId, ...payload }),
  adminChannel: ({ params }) =>
    currentUser("chat.read").pipe(
      Effect.flatMap((me) => chatQueries.adminChannel(params.channelId, me)),
    ),
  adminMessages: ({ params, query }) =>
    currentUser("chat.read").pipe(
      Effect.flatMap((me) => chatQueries.adminMessages(params.channelId, query, me)),
    ),
  adminMemberChannels: ({ params }) =>
    currentUser("chat.read").pipe(
      Effect.flatMap(() => chatQueries.adminMemberChannels(params.userId)),
    ),
}
