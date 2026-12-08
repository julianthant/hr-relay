import { z } from "zod";

export const NotificationChannelSchema = z.enum(["ping", "inbox"]);
export const NotificationReadStateSchema = z.enum(["unread", "read"]);
export const SingleNotificationCommandKindSchema = z.enum([
  "notification-read", "notification-unread", "notification-snooze", "notification-unsnooze",
]);
export const NotificationPublicationDispositionSchema = z.enum(["created", "folded", "existing"]);
export const NotificationWireStateSchema = z.enum([...NotificationReadStateSchema.options, "snoozed"]);
export const NotificationSeveritySchema = z.enum(["info", "warning", "error"]);
export const CollectionNotificationCommandKindSchema = z.enum(["notification-read-all", "notification-unread-all", "notification-snooze-all", "notification-unsnooze-all"]);
