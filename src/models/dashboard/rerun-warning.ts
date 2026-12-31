import { z } from "zod";
import { WorkflowIdSchema } from "../../rules/identity/ids.js";
import { PublicRerunPlanSchema, RerunSourceSchema } from "../run/rerun.js";

export const RerunWarningRequestSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  source: RerunSourceSchema.omit({ copiedFrom: true, gateCorrection: true }),
});
export const RerunWarningWireSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  rerun: PublicRerunPlanSchema,
});
export type RerunWarningWire = z.infer<typeof RerunWarningWireSchema>;
