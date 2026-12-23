import { ProtectedInputBindingsSchema, PublicTransactionKeyDigestSchema, publicTransactionKeyDigest,
  valueFreeProtectedData, type ProtectedInputBinding } from "../write-safety/protected-input.js";
import { z } from "zod";
import { CommandIdSchema, FingerprintSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema, TaskIdSchema, WriteIntentIdSchema, BrowserSystemIdSchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import type { SchemaBoundCanonicalValue } from "../validation/schema-bound-value.js";
import { ContractFieldPathSchema, type AnyCommitTaskContract } from "../task/task-contract.js";
import { ValueFieldPathSchema } from "../workflow/rerun-values.js";
import { RunContinuationSchema } from "./continuation.js";

export const RerunPlanRefusalCodeSchema = z.enum(["target-deleted", "target-not-found", "source-stale", "invalid-state", "schema-mismatch", "invalid-value"]);
export type RerunPlanRefusalCode = z.infer<typeof RerunPlanRefusalCodeSchema>;

export const RerunSourceSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  intent: z.literal("rerun"),
  failureCorrection: z.strictObject({ failureId: z.string().min(1), inputField: z.string().min(1) }).optional(),
  gateCorrection: z.strictObject({ gateId: z.string().min(1), inputField: z.string().min(1) }).optional(),
  selectedStepKeys: z.array(z.string().min(1)),
  copiedFrom: z.array(z.strictObject({
    nodeId: NodeIdSchema,
    fieldPath: ValueFieldPathSchema,
    targetFieldPath: ContractFieldPathSchema,
    targetStepKey: z.string().min(1).optional(),
  })).optional(),
});
export type RerunSource = z.infer<typeof RerunSourceSchema>;

export const RepeatWarningSchema = z.strictObject({
  nodeId: NodeIdSchema,
  taskId: TaskIdSchema,
  system: BrowserSystemIdSchema,
  businessKeyDigest: FingerprintSchema,
  writeIntentId: WriteIntentIdSchema,
  evidenceDigest: FingerprintSchema,
});
export type RepeatWarning = z.infer<typeof RepeatWarningSchema>;

const RerunBindingSchema = z.strictObject({
  source: RerunSourceSchema,
  warnings: z.array(RepeatWarningSchema),
  warningDigest: FingerprintSchema,
  acknowledgment: FingerprintSchema.optional(),
  protectedBindings: ProtectedInputBindingsSchema.optional(),
});
export type RerunPlan = z.infer<typeof RerunPlanSchema>;
export const RerunPlanSchema = RerunBindingSchema.extend({ continuation: RunContinuationSchema.optional() });

export const PublicRerunPlanSchema = RerunBindingSchema.extend({
  warnings: z.array(RepeatWarningSchema.extend({ businessKeyDigest: PublicTransactionKeyDigestSchema })),
});
export function projectRerunPlanForOperator(plan: RerunPlan): z.infer<typeof PublicRerunPlanSchema> {
  const withheld = plan.protectedBindings?.some(({ inputPath }) => inputPath !== "timekeeperName") === true;
  const { continuation: _continuation, ...binding } = plan;
  return PublicRerunPlanSchema.parse({ ...binding, warnings: plan.warnings.map((warning) => ({ ...warning,
    businessKeyDigest: publicTransactionKeyDigest(warning.businessKeyDigest, withheld) })) });
}

export const SourceBoundRunSchema = z.strictObject({
  ...RerunBindingSchema.shape,
  confirmationCommandId: CommandIdSchema,
});
export const RepeatOccurrenceSchema = z.strictObject({
  ...RepeatWarningSchema.shape,
  confirmationCommandId: CommandIdSchema,
  sourceRunId: RunIdSchema,
  sourceVersion: PositiveIntSchema,
  warningDigest: FingerprintSchema,
  baselineEvidence: z.array(z.strictObject({ writeIntentId: WriteIntentIdSchema, evidenceDigest: FingerprintSchema })).min(1),
  protectedBindings: ProtectedInputBindingsSchema.optional(),
});
export type RepeatOccurrence = z.infer<typeof RepeatOccurrenceSchema>;

export function repeatOccurrenceKey(businessKeyDigest: string, confirmationCommandId: string, nodeId: string): string {
  return `hrauto-repeat:v1:${businessKeyDigest}:${confirmationCommandId}:${nodeId}`;
}

export function repeatEvidenceDigest(intent: Readonly<{ status: string; completionProof?: SchemaBoundCanonicalValue; observedProof?: SchemaBoundCanonicalValue }>,
  bindings?: readonly ProtectedInputBinding[]): string {
  const proof = intent.status === "committed" ? intent.completionProof : intent.status === "observed-present" ? intent.observedProof : undefined;
  if (proof === undefined) throw new Error("repeat warning requires settled evidence");
  return repeatProofDigest(proof, bindings);
}

export function repeatProofDigest(proof: SchemaBoundCanonicalValue, bindings?: readonly ProtectedInputBinding[]): string {
  return sha256Hex(canonicalJsonStringify(valueFreeProtectedData(proof, bindings)));
}

export function neededNoWrite({ writeSafety: { completion } }: AnyCommitTaskContract, proof: unknown): boolean {
  if (completion.noWriteNeeded === undefined) return false;
  const parsed = completion.proofSchema.safeParse(proof);
  return parsed.success && Reflect.apply(completion.noWriteNeeded, undefined, [parsed.data]) === true;
}

export function observedWithoutWrite(contract: AnyCommitTaskContract,
  intent: Readonly<{ status: string; observedProof?: SchemaBoundCanonicalValue }>): boolean {
  return intent.status === "observed-present" && neededNoWrite(contract, intent.observedProof?.value);
}
