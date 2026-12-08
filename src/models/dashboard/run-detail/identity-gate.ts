import { StartPlanRequestSchema } from "../start-plan.js";
import { IdentityApprovalShapeSchema } from "../../workflows/separations/identity-approval-choice.js";
import { ActionConfirmWireSchema, ActionDescriptorWireSchema } from "../actions.js";
import { RunDecisionWireSchema } from "../run-decision.js";
import { z } from "zod";
import { IsoInstantSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { refineDecisionActions } from "./decision-actions.js";

/** The identity review: display text and opaque refs only; the evidence packet, digests and node ids stay server-side. */
const IdentityGateOptionWireSchema = z.strictObject({
  /** Opaque; an `answer-identity-gate` command names the candidate by this ref. */
  ref: z.uuid(),
  displayName: z.string().min(1),
  maskedEid: z.string().regex(/^••••\d{4}$/u),
  /** Why this person is on the list, as a closed sentence. */
  origin: z.string().min(1),
});

export const IdentityGateDetailWireSchema = z.strictObject({
  runId: RunIdSchema,
  /** Opaque; binds an answer to this gate's exact evidence. */
  gateRef: z.uuid(),
  label: z.string().min(1),
  parkedAt: IsoInstantSchema,
  /** The run version an answer must CAS against. */
  expectedVersion: z.number().int().positive(),
  /** The log position of the gate's opening, when the run recorded it. */
  order: z.number().int().nonnegative().optional(),
  /** Why Relay asks, as a closed sentence. */
  reason: z.string().min(1),
  /** The Request and UCPath table: display labels and display-safe values. */
  comparisons: z.array(z.strictObject({ label: z.string().min(1), request: z.string().min(1), ucpath: z.string().min(1), agrees: z.boolean() })).min(1),
  options: z.array(IdentityGateOptionWireSchema).min(1),
    /* The SERVER decides how much ceremony the decision costs, so a surface cannot quietly turn a risky approval into one click. */
  approvalShape: IdentityApprovalShapeSchema.exclude(["type-the-eid"]),
  /** Ref frontend-backend-integration: an interactive control exists only because the server said so. */
  actions: z.array(ActionDescriptorWireSchema).min(1),
  decision: RunDecisionWireSchema.optional(),
  /** The fill row's lookup: a typed value starts this one-field rerun, which replaces the parked run; it never answers the gate. */
  correction: z.strictObject({
    inputField: z.string().min(1), label: z.string().min(1), placeholder: z.string().min(1), pattern: z.string().min(1),
    expectedVersion: z.number().int().positive(), confirm: ActionConfirmWireSchema, request: StartPlanRequestSchema,
  }).optional(),
}).superRefine((gate, context) => {
  refineDecisionActions(gate.decision, gate.actions, context, ["decision"]);
  if (gate.approvalShape !== (gate.options.length > 1 ? "choose-a-candidate" : "one-click")) {
    context.addIssue({ code: "custom", path: ["approvalShape"], message: "presentation must match the shown candidate count" });
  }
  if (new Set(gate.options.map(({ ref }) => ref)).size !== gate.options.length) {
    context.addIssue({ code: "custom", path: ["options"], message: "gate options must be unique by ref" });
  }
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
