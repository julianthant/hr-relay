import { z } from "zod";
import { CommandIdSchema, PositiveIntSchema, RunIdSchema } from "../../rules/identity/ids.js";

export const RetryCommandResultWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({
    state: z.literal("recorded"),
    commandId: CommandIdSchema,
    target: z.strictObject({ runId: RunIdSchema, expectedVersion: PositiveIntSchema }),
    successorRunId: RunIdSchema,
  }).refine(result => result.target.runId !== result.successorRunId, "a Retry creates a distinct run"),
]);

export type RetryCommandResultWire = z.infer<typeof RetryCommandResultWireSchema>;
