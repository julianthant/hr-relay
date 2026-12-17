import { z } from "zod";
import { referenceComparisonForGate } from "../processing/workbooks/reference-fields.js";
import { gateDecisionEntries } from "./gate-decision-entries.js";
import { GateIdSchema, WorkflowIdSchema, NodeIdSchema } from "../../rules/identity/ids.js";
import { EvidenceLeafPathSchema } from "./evidence-classification.js";
import { OcrApprovalReferenceSchema } from "../workflows/ocr/result.js";
import { OperatorGateResolutionSchema } from "../workflow/gates.js";

export const SNAPSHOT_APPROVAL_DECISIONS = Object.freeze([
  Object.freeze({ workflowId: WorkflowIdSchema.parse("ocr"), gateId: GateIdSchema.parse("approve-records"), result: OcrApprovalReferenceSchema }),
]);

export function findSnapshotApprovalDecision(workflowId: string, gateId: string) {
  return SNAPSHOT_APPROVAL_DECISIONS.find(declaration => declaration.workflowId === workflowId && declaration.gateId === gateId);
}

export const GateDecisionOutcomeSchema = z.enum([
  "taken", "not-taken", "blocked", ...OperatorGateResolutionSchema.options,
]);
export type GateDecisionOutcome = z.infer<typeof GateDecisionOutcomeSchema>;

export const GateDecisionArmSchema = z.strictObject({
  value: z.string().min(1),
  outcome: GateDecisionOutcomeSchema,
  summary: z.string().min(1),
  label: z.string().min(1),
  hint: z.string().min(1).optional(),
  rejectReason: z.string().min(1).optional(),
}).superRefine((arm, context) => {
  if ((arm.outcome === "rejected") !== (arm.rejectReason !== undefined)) context.addIssue({ code: "custom", path: ["rejectReason"], message: "a rejected arm, and only a rejected arm, declares its recorded reason" });
});

export const GateResolutionPolicySchema = z.union([
  z.strictObject({ source: z.literal("operator") }),
  z.strictObject({ source: z.literal("workbook-reference"), boundInputPath: EvidenceLeafPathSchema,
    inputCondition: z.strictObject({ path: EvidenceLeafPathSchema, equals: z.string().min(1) }) }),
  z.strictObject({ source: z.literal("workbook-reference"), boundNodeId: NodeIdSchema, boundOutputPath: EvidenceLeafPathSchema }),
]);

export const GateDecisionDeclarationSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  gateId: GateIdSchema,
  resolution: GateResolutionPolicySchema,
  decisionPath: EvidenceLeafPathSchema,
  arms: z.array(GateDecisionArmSchema).min(1),
  boundEvidencePath: EvidenceLeafPathSchema.optional(),
}).superRefine((declaration, context) => {
  if (declaration.resolution.source === "workbook-reference" && declaration.boundEvidencePath === undefined) {
    context.addIssue({ code: "custom", path: ["boundEvidencePath"], message: "workbook reference resolution requires a bound result digest" });
  }
  const values = declaration.arms.map((arm) => arm.value);
  if (new Set(values).size !== values.length) {
    context.addIssue({
      code: "custom",
      path: ["arms"],
      message: "a gate decision arm value is declared twice; one stored value has one outcome",
    });
  }
});
export type GateDecisionDeclaration = z.infer<typeof GateDecisionDeclarationSchema>;

export const GATE_DECISIONS: readonly GateDecisionDeclaration[] = Object.freeze(
  gateDecisionEntries.map((entry) => Object.freeze(GateDecisionDeclarationSchema.parse(entry))),
);

const BY_WORKFLOW_AND_GATE = new Map<string, GateDecisionDeclaration>();
for (const declaration of GATE_DECISIONS) {
  const key = `${declaration.workflowId}\u0000${declaration.gateId}`;
  if (BY_WORKFLOW_AND_GATE.has(key)) {
    throw new Error(
      `gate decision for ${declaration.workflowId}/${declaration.gateId} is declared twice`,
    );
  }
  BY_WORKFLOW_AND_GATE.set(key, declaration);
}

export function findGateDecision(
  workflowId: string,
  gateId: string,
): GateDecisionDeclaration | undefined {
  const declared = BY_WORKFLOW_AND_GATE.get(`${workflowId}\u0000${gateId}`);
  if (declared !== undefined || referenceComparisonForGate(gateId) === undefined) return declared;
  return GateDecisionDeclarationSchema.parse({
    workflowId, gateId, decisionPath: "decision", resolution: { source: "operator" },
    arms: [{ value: "continue", outcome: "approved", label: "Continue anyway",
      summary: "an operator accepted the displayed workbook field differences" }],
  });
}

export function gateDecisionFor(workflowId: string, gateId: string): GateDecisionDeclaration {
  const declaration = findGateDecision(workflowId, gateId);
  if (declaration === undefined) {
    throw new Error(
      `no declared gate decision for ${workflowId}/${gateId}; add it to `
      + "src/domain/trust/gate-decisions.ts — a receipt never guesses what a human decided",
    );
  }
  return declaration;
}

export function gateDecisionArm(
  declaration: GateDecisionDeclaration,
  storedValue: unknown,
): z.infer<typeof GateDecisionArmSchema> {
  const arm = typeof storedValue === "string"
    ? declaration.arms.find((candidate) => candidate.value === storedValue)
    : undefined;
  if (arm === undefined) {
    throw new Error(
      `gate ${declaration.workflowId}/${declaration.gateId} stored `
      + `${JSON.stringify(storedValue)} at "${declaration.decisionPath}", and no declared arm `
      + `matches it (declared: ${declaration.arms.map((candidate) => candidate.value).join(", ")}); `
      + "refusing to describe a human decision this build does not recognise",
    );
  }
  return arm;
}
