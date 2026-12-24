import { ActionDescriptorWireSchema } from "../actions.js";
import { RunDecisionWireSchema } from "../run-decision.js";
import { z } from "zod";
import { IsoInstantSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { refineDecisionActions } from "./decision-actions.js";

const IdentityGateOptionWireSchema = z.strictObject({
  ref: z.uuid(),
  displayName: z.string().min(1),
  maskedEid: z.string().regex(/^••••\d{4}$/u),
  origin: z.string().min(1),
});

export const IdentityGateDetailWireSchema = z.strictObject({
  runId: RunIdSchema,
  gateRef: z.uuid(),
  label: z.string().min(1),
  parkedAt: IsoInstantSchema,
  expectedVersion: z.number().int().positive(),
  order: z.number().int().nonnegative().optional(),
  reason: z.string().min(1),
  comparisons: z.array(z.strictObject({ label: z.string().min(1), request: z.string().min(1), ucpath: z.string().min(1), agrees: z.boolean() })).min(1),
  options: z.array(IdentityGateOptionWireSchema).length(1),
  actions: z.array(ActionDescriptorWireSchema).min(1),
  decision: RunDecisionWireSchema.optional(),
}).superRefine((gate, context) => {
  refineDecisionActions(gate.decision, gate.actions, context, ["decision"]);
  const targeted = gate.actions.filter((action) => action.kind === "command"
    && action.command === "resolve-gate"
    && action.expectedVersion === gate.expectedVersion);
  if (targeted.length !== gate.actions.length) {
    context.addIssue({
      code: "custom",
      path: ["actions"],
      message: "every identity-gate action must be a resolve-gate at this exact run version",
    });
  }
});
export type IdentityGateDetailWire = z.infer<typeof IdentityGateDetailWireSchema>;
