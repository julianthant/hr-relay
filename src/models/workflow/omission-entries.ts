import { OperationWritePhaseSchema } from "../task/contract-vocabulary.js";
import { z } from "zod";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { TimelineCategoryKeySchema } from "./presentation.js";

export const StepLockReasonSchema = z.enum(["bound-read", "guard-read"]);
export type StepLockReason = z.infer<typeof StepLockReasonSchema>;
export const StartRowLockReasonSchema = z.enum(["form-action", "approval", "bound-read", "guard-read"]);
export type StartRowLockReason = z.infer<typeof StartRowLockReasonSchema>;
export const StartRowKindSchema = z.enum(["switch", "locked-manual", "locked"]);
export type StartRowKind = z.infer<typeof StartRowKindSchema>;
export const StartRowOffSchema = z.enum(["manual", "values"]);
export type StartRowOff = z.infer<typeof StartRowOffSchema>;

export const StartRowMemberSchema = z.strictObject({
  workflow: z.string().min(1).optional(),
  step: TimelineCategoryKeySchema,
  nodes: z.array(z.string().min(1)).min(1).optional(),
  phase: OperationWritePhaseSchema.optional(),
});
export type StartRowMember = z.infer<typeof StartRowMemberSchema>;
export const StartRowTargetSchema = z.strictObject({
  workflow: z.string().min(1).optional(),
  step: TimelineCategoryKeySchema,
});
export type StartRowTarget = z.infer<typeof StartRowTargetSchema>;
export const StartRowDeclarationSchema = z.strictObject({
  key: TimelineCategoryKeySchema,
  label: z.string().min(1),
  members: z.array(StartRowMemberSchema).min(1),
  target: StartRowTargetSchema.optional(),
});
export type StartRowDeclaration = z.infer<typeof StartRowDeclarationSchema>;

export const JsonFactsSchema = z.record(z.string(), JsonValueSchema);

export const StepOmissionEntrySchema = z.strictObject({
  workflow: z.string().min(1).optional(),
  step: TimelineCategoryKeySchema,
  facts: JsonFactsSchema,
  labels: z.record(z.string(), z.string().min(1)).optional(),
});
export type StepOmissionEntry = z.infer<typeof StepOmissionEntrySchema>;

const uniqueSteps = (entries: readonly StepOmissionEntry[], ctx: z.RefinementCtx): void => {
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.workflow ?? null, entry.step]);
    if (seen.has(key)) ctx.addIssue({ code: "custom", message: `step "${entry.step}" is omitted twice` });
    seen.add(key);
  }
};

export const StepOmissionsSchema = z.array(StepOmissionEntrySchema).min(1).superRefine(uniqueSteps);
export const RequestedOmissionsSchema = z.array(StepOmissionEntrySchema).superRefine(uniqueSteps);
export type StepOmissions = z.infer<typeof StepOmissionsSchema>;

export function delegatedStepOmissions(entries: readonly StepOmissionEntry[] | undefined, workflow: string): StepOmissions | undefined {
  const own = (entries ?? []).flatMap(({ workflow: target, ...entry }) => target === workflow ? [entry] : []);
  return own.length === 0 ? undefined : StepOmissionsSchema.parse(own);
}

export const OmittedStepResultArmSchema = z.strictObject({
  state: z.literal("omitted"),
  step: TimelineCategoryKeySchema,
});
export type OmittedStepResultArm = z.infer<typeof OmittedStepResultArmSchema>;
