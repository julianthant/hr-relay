import { z } from "zod";
import { NotificationListedTargetSchema, NotificationCollectionTargetSchema } from "../../../models/notifications/notifications.js";
import { ActorIdSchema, NotificationIdSchema, PositiveIntSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";
import { CollectionNotificationCommandKindSchema, SingleNotificationCommandKindSchema } from "../../../models/notifications/notification-vocabulary.js";

export const NotificationCommandRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("notification"), type: SingleNotificationCommandKindSchema, target: z.strictObject({ notificationId: NotificationIdSchema, actorId: ActorIdSchema, expectedVersion: PositiveIntSchema }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("notification"), type: CollectionNotificationCommandKindSchema, target: NotificationCollectionTargetSchema }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("notification"), type: z.enum(["notification-clear", "notification-read-listed"]), target: NotificationListedTargetSchema }),
]);
