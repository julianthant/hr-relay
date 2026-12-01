import { z } from "zod";
import { PositiveIntSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { RunPauseSchema } from "../run/record.js";

export const ApplicationLifecycleSchema = z.strictObject({
  runtimeGeneration: PositiveIntSchema,
  state: z.enum(["ready", "pausing", "quitting"]),
  pause: z.enum(["running", "pause-pending", "paused"]),
  targets: z.array(z.strictObject({ runId: RunIdSchema, expectedVersion: PositiveIntSchema,
    pause: RunPauseSchema.optional(), pauseUnavailable: z.boolean().optional() })),
  update: z.enum(["installer-unavailable", "deferred", "idle", "pending"]),
  /** Pause all and quit is refused while an active run's workflow is missing from this build. */
  quitUnavailable: z.literal(true).optional(),
});
export type ApplicationLifecycle = z.infer<typeof ApplicationLifecycleSchema>;
