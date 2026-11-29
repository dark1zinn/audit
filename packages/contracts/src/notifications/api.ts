import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { CommandErrors } from "../errors.ts"
import { Authentication } from "../http.ts"
import { NotificationId } from "@audit/domain/ids"
import {
  Notification,
  NotificationSettings,
  PushSubscriptionInput,
  RemovePushSubscriptionInput,
  UpdateNotificationPrefInput,
  UpdateQuietHoursInput,
} from "@audit/domain/notifications/schema"

/** The caller's inbox and delivery settings. Every route is scoped to the caller. */
export const NotificationsApi = HttpApiGroup.make("notifications")
  .add(
    HttpApiEndpoint.get("list", "/api/notifications", {
      query: { archived: Schema.optional(Schema.Literals(["true", "false"])) },
      success: Schema.Array(Notification),
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("readAll", "/api/notifications/read-all", {
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("read", "/api/notifications/:notificationId/read", {
      params: { notificationId: NotificationId },
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("unread", "/api/notifications/:notificationId/unread", {
      params: { notificationId: NotificationId },
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("archive", "/api/notifications/:notificationId/archive", {
      params: { notificationId: NotificationId },
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("unarchive", "/api/notifications/:notificationId/unarchive", {
      params: { notificationId: NotificationId },
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("settings", "/api/notifications/settings", {
      success: NotificationSettings,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("updatePref", "/api/notifications/prefs", {
      payload: UpdateNotificationPrefInput,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("updateQuietHours", "/api/notifications/quiet-hours", {
      payload: UpdateQuietHoursInput,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("subscribePush", "/api/notifications/push", {
      payload: PushSubscriptionInput,
      error: CommandErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("unsubscribePush", "/api/notifications/push/remove", {
      payload: RemovePushSubscriptionInput,
      error: CommandErrors,
    }),
  )
  .middleware(Authentication)
