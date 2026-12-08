import { z } from "zod";
import { IsoInstantSchema, NotificationIdSchema, PositiveIntSchema } from "../../rules/identity/ids.js";
import { NotificationReadStateSchema } from "./notification-vocabulary.js";

export const NotificationSnoozeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("not-snoozed") }),
  z.strictObject({ state: z.literal("snoozed"), until: IsoInstantSchema }),
]);

export const NotificationStateRequestSchema = z.strictObject({
  notificationId: NotificationIdSchema,
  expectedVersion: PositiveIntSchema,
  status: NotificationReadStateSchema,
  snooze: NotificationSnoozeSchema,
  /** Present only to clear the row; otherwise the row keeps its clearedAt. */
  clearedAt: IsoInstantSchema.optional(),
  updatedAt: IsoInstantSchema,
});
