/** Handlers for the `notifications` API group. */
import * as notificationCommands from "@audit/application/notifications/commands"
import * as notificationQueries from "@audit/application/notifications/queries"
import type { GroupHandlers } from "../contract/handlers.ts"
import type { ServerServices } from "../services.ts"

export const notificationsHandlers: GroupHandlers<"notifications", ServerServices> = {
  list: ({ query }) => notificationQueries.myNotifications(query.archived === "true"),
  readAll: () => notificationCommands.markAllNotificationsRead.execute({}),
  read: ({ params }) =>
    notificationCommands.markNotificationRead.execute({ notificationId: params.notificationId }),
  unread: ({ params }) =>
    notificationCommands.markNotificationUnread.execute({ notificationId: params.notificationId }),
  archive: ({ params }) =>
    notificationCommands.archiveNotification.execute({ notificationId: params.notificationId }),
  unarchive: ({ params }) =>
    notificationCommands.unarchiveNotification.execute({ notificationId: params.notificationId }),
  settings: () => notificationQueries.notificationSettings(),
  updatePref: ({ payload }) => notificationCommands.updateNotificationPref.execute(payload),
  updateQuietHours: ({ payload }) => notificationCommands.updateQuietHours.execute(payload),
  subscribePush: ({ payload }) => notificationCommands.subscribePush.execute(payload),
  unsubscribePush: ({ payload }) => notificationCommands.unsubscribePush.execute(payload),
}
