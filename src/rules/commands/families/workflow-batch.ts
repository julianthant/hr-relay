import { z } from "zod";
import { PositiveIntSchema, RunSessionIdSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";

export const WorkflowBatchCommandRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("workflow-batch"),
  type: z.literal("set-batch-grouping"),
  target: z.strictObject({ batchId: RunSessionIdSchema, expectedVersion: PositiveIntSchema }),
  payload: z.strictObject({ groupInQueue: z.boolean() }),
});
