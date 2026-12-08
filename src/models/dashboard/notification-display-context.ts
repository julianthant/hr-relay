import { z } from "zod";
import { StorageHealthConcernSchema } from "../../rules/notifications/notification-triggers.js";

export const NotificationDisplayContextSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("storage"), concern: StorageHealthConcernSchema }),
  z.strictObject({ state: z.literal("available"), workflow: z.string().min(1), subject: z.string().min(1) }),
  z.strictObject({ state: z.literal("workflow-only"), workflow: z.string().min(1) }),
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("not-applicable") }),
]);

export type NotificationDisplayContext = z.infer<typeof NotificationDisplayContextSchema>;
