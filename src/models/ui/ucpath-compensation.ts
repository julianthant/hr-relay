import { z } from "zod";
import { EidSchema, IsoInstantSchema, PageStateIdSchema } from "../../rules/identity/ids.js";
import { UcpathUsDateSchema } from "./ucpath-smart-hr-termination.js";
import type { MutationCapability } from "./driver.js";

export const CompensationJobSchema = z.strictObject({ emplId: EidSchema, expectedName: z.string().trim().min(1),
  emplRecord: z.string().regex(/^\d+$/u), positionNumber: z.string().regex(/^\d{7,8}$/u), jobCode: z.string().regex(/^\d{6}$/u) });
export const CompensationHistoryRowSchema = z.strictObject({ effectiveDate: UcpathUsDateSchema, sequence: z.int().nonnegative(),
  jobCode: z.string().regex(/^\d{6}$/u), positionNumber: z.string().regex(/^\d{7,8}$/u), hourlyRate: z.number().positive().nullable(),
  action: z.string().min(1), actionReason: z.string() });
export const CompensationSourceSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("no-active-job"), observedAt: IsoInstantSchema }),
  z.strictObject({ state: z.literal("read"), job: CompensationJobSchema, history: z.array(CompensationHistoryRowSchema).min(1), observedAt: IsoInstantSchema }),
]);
export const CompensationTargetSchema = CompensationJobSchema.omit({ jobCode: true }).extend({ effectiveDate: UcpathUsDateSchema,
  oldRate: z.literal(18), newRate: z.literal(18.25), action: z.literal("PAY"), actionReason: z.literal("EQU"), comments: z.string().min(1) });
export const COMPENSATION_STAGED = PageStateIdSchema.parse("ucpath.paypath.compensation-staged");
export const CompensationStagedSchema = z.strictObject({ pageStateId: z.literal(COMPENSATION_STAGED), target: CompensationTargetSchema,
  displayedName: z.string().min(1), observedAt: IsoInstantSchema });
export const CompensationProofSchema = CompensationTargetSchema.extend({ kind: z.literal("ucpath-paypath-compensation"),
  transactionId: z.string().regex(/^P\d{6,}$/u), workflowStatus: z.literal("Submitted"), requestStatus: z.enum(["Pending Approval", "Approved"]),
  source: z.literal("paypath-linked-saved-detail-read") });
export const CompensationProbeReadSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("new"), observedAt: IsoInstantSchema }),
  z.strictObject({ state: z.literal("filed"), proof: CompensationProofSchema, observedAt: IsoInstantSchema }),
  z.strictObject({ state: z.literal("unknown"), reason: z.string().min(1), observedAt: IsoInstantSchema }),
]);
export type CompensationJob = z.output<typeof CompensationJobSchema>;
export type CompensationHistoryRow = z.output<typeof CompensationHistoryRowSchema>;
export type CompensationTarget = z.output<typeof CompensationTargetSchema>;
export type CompensationProof = z.output<typeof CompensationProofSchema>;
export interface UcpathCompensationDriver {
  readCompensationSource(input: Readonly<{ emplId: z.output<typeof EidSchema> }>, capture: () => Promise<void>): Promise<z.output<typeof CompensationSourceSchema>>;
  stageCompensation(input: CompensationTarget, capture: () => Promise<void>): Promise<z.output<typeof CompensationStagedSchema>>;
  probeCompensation(input: CompensationTarget): Promise<z.output<typeof CompensationProbeReadSchema>>;
  submitCompensation(input: CompensationTarget, capability: MutationCapability): Promise<void>;
  readCompensationReceipt(input: CompensationTarget): Promise<z.output<typeof CompensationProbeReadSchema>>;
}
