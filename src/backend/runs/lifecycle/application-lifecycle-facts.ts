import { z } from "zod";
import { ApplicationPauseStateSchema } from "../../../models/dashboard/application-lifecycle.js";
import { RunPauseSchema } from "../../../models/run/record.js";
import { PositiveIntSchema, RunIdSchema } from "../../../rules/identity/ids.js";

export const LifecycleFactsSchema = z.strictObject({
  runtimeGeneration: PositiveIntSchema.nullable(),
  admission: z.enum(["open", "draining"]),
  pause: ApplicationPauseStateSchema,
  busy: z.boolean(),
  quitHeld: z.boolean(),
  quitReady: z.boolean(),
  runs: z.array(z.strictObject({
    runId: RunIdSchema, expectedVersion: PositiveIntSchema, workflow: z.string().min(1), parkedWrite: z.boolean(),
    pause: RunPauseSchema.optional(), resumeUnavailable: z.boolean(), pauseRefused: z.boolean(),
  })),
});
