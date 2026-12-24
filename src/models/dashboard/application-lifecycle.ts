import { z } from "zod";
import { PositiveIntSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { RunPauseSchema } from "../run/record.js";

export const ApplicationPauseStateSchema = z.enum(["running", "pause-pending", "paused"]);

export const ApplicationLifecycleSchema = z.strictObject({
  runtimeGeneration: PositiveIntSchema,
  state: z.enum(["ready", "pausing", "quitting"]),
  pause: ApplicationPauseStateSchema,
  targets: z.array(z.strictObject({ runId: RunIdSchema, expectedVersion: PositiveIntSchema,
    pause: RunPauseSchema.optional(), pauseUnavailable: z.boolean().optional(), resumeUnavailable: z.boolean().optional() })),
  update: z.enum(["installer-unavailable", "deferred", "idle", "pending"]),
  quitUnavailable: z.literal(true).optional(),
});
export type ApplicationLifecycle = z.infer<typeof ApplicationLifecycleSchema>;

export const QuitCheckSchema = z.union([z.strictObject({ unreadableWriteRunId: RunIdSchema }), ApplicationLifecycleSchema]);
export type QuitCheck = z.infer<typeof QuitCheckSchema>;
