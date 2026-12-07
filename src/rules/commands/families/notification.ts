import { z } from "zod";
import { NotificationClearTargetSchema, NotificationCollectionTargetSchema } from "../../../models/notifications/notifications.js";
import { ActorIdSchema, NotificationIdSchema, PositiveIntSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";
import { SingleNotificationCommandKindSchema } from "../../../models/notifications/notification-vocabulary.js";

export const NotificationCommandRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("notification"), type: SingleNotificationCommandKindSchema, target: z.strictObject({ notificationId: NotificationIdSchema, actorId: ActorIdSchema, expectedVersion: PositiveIntSchema }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("notification"), type: z.enum(["notification-read-all", "notification-unread-all", "notification-snooze-all", "notification-unsnooze-all"]), target: NotificationCollectionTargetSchema }),
  // Clear names exactly the rows it hides, so one transaction clears all of them or none.
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("notification"), type: z.literal("notification-clear"), target: NotificationClearTargetSchema }),
]);
