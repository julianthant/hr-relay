import { z } from "zod";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { FingerprintSchema, IsoInstantSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema,
  TaskIdSchema, WorkflowIdSchema, WriteIntentIdSchema } from "../../rules/identity/ids.js";
import { FactProvenanceSchema } from "../workflow/checkpoint.js";
import { RerunValueMappingSchema } from "../workflow/rerun-values.js";
import { StepOmissionsSchema } from "../workflow/step-omission.js";
import { OperationWritePhaseSchema } from "../task/contract-vocabulary.js";
import { BrowserPresentationModeSchema, RunPrioritySchema } from "../run/envelope.js";
import { WorkbookIdSchema, WorkbookRevisionSchema } from "./workbooks.js";
import { DurableWriteDispositionSchema } from "../write-safety/write-resolution.js";
import { RunOutcomeSchema } from "../run/lifecycle-vocabulary.js";

export const RerunValuesRequestSchema = z.strictObject({ runId: RunIdSchema, expectedVersion: PositiveIntSchema });
const CompletionStateSchema = z.enum(["completed", "failed", "unfinished"]);
const NodeCompletionSchema = z.strictObject({
  nodeId: NodeIdSchema,
  phase: OperationWritePhaseSchema.optional(),
  state: CompletionStateSchema,
  reason: z.enum(["checkpoint", "gate-result", "settled-transaction", "delegation-settled", "previewed", "prepared", "already-present",
    "completed-execution", "condition-skipped", "failure", "incomplete-execution", "operator-asserted", "step-omitted", "not-recorded"]),
});
const StepCompletionSchema = z.strictObject({ key: z.string().min(1), state: CompletionStateSchema, nodes: z.array(NodeCompletionSchema).min(1) });
const CandidateCoordinatesSchema = RerunValueMappingSchema.extend({
  sourceStepKey: z.string().min(1),
});
const ValueCandidateSchema = z.discriminatedUnion("state", [
  CandidateCoordinatesSchema.extend({
    state: z.literal("available"),
    value: JsonValueSchema,
    checkpoint: z.strictObject({ attempt: PositiveIntSchema, claimGeneration: PositiveIntSchema.optional(), writtenAt: IsoInstantSchema }),
    provenance: FactProvenanceSchema,
  }),
  CandidateCoordinatesSchema.extend({
    state: z.literal("unavailable"),
    reason: z.enum(["not-completed", "not-recorded", "provenance-unavailable", "protected", "target-invalid"]),
  }),
]);

export const RerunValuesSnapshotSchema = z.strictObject({
  sourceInput: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("available"), value: JsonValueSchema }),
    z.strictObject({ state: z.literal("partial"), value: z.record(z.string(), JsonValueSchema), identityCopied: z.boolean() }),
    z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["protected", "incompatible"]) }),
  ]),
  source: z.strictObject({
    runId: RunIdSchema, version: PositiveIntSchema, workflow: WorkflowIdSchema,
    descriptorVersion: PositiveIntSchema, contractFingerprint: FingerprintSchema,
    outcome: RunOutcomeSchema.extract(["done", "failed", "interrupted", "cancelled"]),
    dryRun: z.boolean(), priority: RunPrioritySchema, browserMode: BrowserPresentationModeSchema.optional(),
  }),
  spreadsheets: z.array(z.strictObject({ typeId: WorkbookIdSchema, libraryId: WorkbookIdSchema, sheetId: WorkbookIdSchema,
    version: WorkbookRevisionSchema.optional() })).optional(),
  steps: z.array(StepCompletionSchema),
  retainedSteps: z.array(z.strictObject({ key: z.string().min(1), repeatable: z.boolean() })).optional(),
  children: z.array(z.strictObject({ workflow: WorkflowIdSchema, steps: z.array(StepCompletionSchema) })).optional(),
  failedDownloads: z.number().int().positive().optional(),
  failedMembers: z.array(RunIdSchema).min(1).optional(),
  values: z.array(ValueCandidateSchema),
  typed: StepOmissionsSchema.optional(),
  transactions: z.array(z.strictObject({
    stepKey: z.string().min(1), nodeId: NodeIdSchema, taskId: TaskIdSchema,
    writeIntentId: WriteIntentIdSchema, evidenceDigest: FingerprintSchema,
    disposition: DurableWriteDispositionSchema,
    filedBySource: z.boolean(),
  })),
});
export type RerunValuesSnapshot = z.infer<typeof RerunValuesSnapshotSchema>;
export const RerunValuesRefusalCodeSchema = z.enum([
  "target-deleted", "target-not-found", "source-stale", "source-archived", "source-ineligible",
  "descriptor-mismatch", "source-invalid", "sample-run",
]);
export type RerunValuesRefusalCode = z.infer<typeof RerunValuesRefusalCodeSchema>;
export const RerunValuesResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("available"), snapshot: RerunValuesSnapshotSchema }),
  z.strictObject({ state: z.literal("refused"), code: RerunValuesRefusalCodeSchema }),
]);
export type RerunValuesResponse = z.infer<typeof RerunValuesResponseSchema>;
