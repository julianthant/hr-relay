import { z } from "zod";
import { DataObservationOriginsSchema, observationLeafPaths } from "../events/data-observation-origin.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { TransactionOutcomeSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { ContractFieldPathSchema, type FreshnessPolicy } from "../task/task-contract.js";
import {
  FingerprintSchema, IsoInstantSchema, ItemIdSchema,
  NodeIdSchema, type NodeId, PositiveIntSchema, RunIdSchema,
  WorkflowIdSchema, WriteIntentIdSchema,
} from "../../rules/identity/ids.js";
import { SchemaBoundCanonicalValueSchema } from "../validation/schema-bound-value.js";
import type { RuntimeFlowNode } from "./graph.js";
import { DeclaredActionIdentitySchema } from "./operation-action-identity.js";
import { FactProvenanceSourceSchema } from "../task/contract-vocabulary.js";

export { assertCheckpointFreshness, auditCheckpointFreshness, reachableCommits, resolveFreshnessBound } from "./checkpoint-freshness.js";

export const FactProvenanceSchema = z.strictObject({
  path: ContractFieldPathSchema,
  source: FactProvenanceSourceSchema,
  observedAt: IsoInstantSchema,
  originalObservedAt: IsoInstantSchema,
  correctedAt: IsoInstantSchema.optional(),
  supersedes: IsoInstantSchema.optional(),
});
export type FactProvenance = z.infer<typeof FactProvenanceSchema>;

function hasOutputPath(value: unknown, path: string): boolean {
  for (const segment of path.split(".")) {
    if (value === null || typeof value !== "object") return false;
    value = Reflect.get(value, segment);
  }
  return value !== undefined;
}

export const RunCheckpointRecordSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  itemId: ItemIdSchema,
  nodeId: NodeIdSchema,
  attempt: PositiveIntSchema,
  claimGeneration: PositiveIntSchema,
  runId: RunIdSchema,
  output: SchemaBoundCanonicalValueSchema.extend({
    reusedWrite: z.strictObject({ writeIntentId: WriteIntentIdSchema, publicationEventId: z.uuid() }).optional(),
  }),
  descriptorVersion: PositiveIntSchema,
  contractFingerprint: FingerprintSchema,
  implFingerprint: FingerprintSchema,
  provenance: z.array(FactProvenanceSchema),
  writtenAt: IsoInstantSchema,
  operationSources: z.array(z.strictObject({ path: ContractFieldPathSchema, identity: DeclaredActionIdentitySchema })).optional(),
  observationOrigins: DataObservationOriginsSchema.optional(),
  assertion: z.strictObject({
    step: z.string().min(1),
    assertedAt: IsoInstantSchema,
  }).optional(),
}).refine(record => {
  if (record.output.reusedWrite === undefined) return true;
  const outcome = TransactionOutcomeSchema.safeParse(record.output.value);
  return record.assertion === undefined && outcome.success && outcome.data.disposition === "already-present"
    && outcome.data.proofSource === "durable-intent";
}, { path: ["output", "reusedWrite"], message: "a reused write link requires an already-present durable intent outcome" }).superRefine((record, context) => {
  if (record.observationOrigins !== undefined) {
    const expected = new Set(observationLeafPaths(record.output.value).map(path => JSON.stringify(path)));
    const actual = new Set(record.observationOrigins.map(entry => JSON.stringify(entry.path)));
    if (expected.size !== actual.size || [...expected].some(path => !actual.has(path))) context.addIssue({ code: "custom", path: ["observationOrigins"], message: "observation origins must cover exact typed output leaf addresses" });
  }
}).superRefine((record, context) => {
  const paths = new Set<string>();
  for (const [index, source] of (record.operationSources ?? []).entries()) {
    const identity = source.identity;
    if (paths.has(source.path) || identity.runId !== record.runId || identity.nodeId !== record.nodeId
      || identity.attempt !== record.attempt || identity.claimGeneration !== record.claimGeneration
      || identity.definitionFingerprint !== record.contractFingerprint || (identity.state !== undefined && identity.state !== "completed")) {
      context.addIssue({ code: "custom", path: ["operationSources", index], message: "checkpoint operation source identity mismatch or duplicate path" });
    }
    paths.add(source.path);
    if (!hasOutputPath(record.output.value, source.path)) context.addIssue({ code: "custom", path: ["operationSources", index, "path"], message: "checkpoint operation source field unavailable" });
  }
});
export type RunCheckpointRecord = z.infer<typeof RunCheckpointRecordSchema>;

export const CheckpointExpectationSchema = z.strictObject({
  descriptorVersion: PositiveIntSchema,
  contractFingerprint: FingerprintSchema,
  implFingerprint: FingerprintSchema,
  outputSchemaHash: FingerprintSchema,
});
export type CheckpointExpectation = z.infer<typeof CheckpointExpectationSchema>;

export const CheckpointMissReasonSchema = z.enum([
  "no-checkpoint",
  "descriptor-version-mismatch",
  "contract-fingerprint-mismatch",
  "impl-fingerprint-mismatch",
  "output-schema-mismatch",
  "payload-invalid",
]);
export type CheckpointMissReason = z.infer<typeof CheckpointMissReasonSchema>;

export type CheckpointLoad<Output> =
  | Readonly<{ found: true; output: Output; provenance: readonly FactProvenance[]; attempt: number; runId: string }>
  | Readonly<{ found: false; reason: CheckpointMissReason; detail: string }>;

export function loadCheckpoint<OutputSchema extends z.ZodType>(
  stored: RunCheckpointRecord | undefined,
  expectation: CheckpointExpectation,
  outputSchema: OutputSchema,
): CheckpointLoad<z.output<OutputSchema>> {
  if (stored === undefined) {
    return { found: false, reason: "no-checkpoint", detail: "no checkpoint row exists for this node" };
  }
  const record = RunCheckpointRecordSchema.parse(stored);
  if (record.descriptorVersion !== expectation.descriptorVersion || record.contractFingerprint !== expectation.contractFingerprint) {
    return { found: false,
      reason: record.descriptorVersion === expectation.descriptorVersion ? "contract-fingerprint-mismatch" : "descriptor-version-mismatch",
      detail: `checkpoint ${record.nodeId} is bound to descriptor v${String(record.descriptorVersion)} / ${record.contractFingerprint}; `
        + `this build requires v${String(expectation.descriptorVersion)} / ${expectation.contractFingerprint}` };
  }
  if (record.implFingerprint !== expectation.implFingerprint) {
    return {
      found: false,
      reason: "impl-fingerprint-mismatch",
      detail: `checkpoint ${record.nodeId} was produced by implementation ${record.implFingerprint}, `
        + `and this build binds ${expectation.implFingerprint}`,
    };
  }
  if (record.output.schemaHash !== expectation.outputSchemaHash) {
    return {
      found: false,
      reason: "output-schema-mismatch",
      detail: `checkpoint ${record.nodeId} stores a payload bound to schema ${record.output.schemaHash}, `
        + `and this build parses ${expectation.outputSchemaHash}`,
    };
  }

  const parsed = outputSchema.safeParse(record.output.value);
  if (!parsed.success) {
    return {
      found: false,
      reason: "payload-invalid",
      detail: `checkpoint ${record.nodeId} payload no longer parses: `
        + parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    };
  }
  return { found: true, output: parsed.data, provenance: record.provenance, attempt: record.attempt, runId: record.runId };
}

export const CheckpointPatchSchema = z.strictObject({
  nodeId: NodeIdSchema,
  fieldPath: ContractFieldPathSchema,
  value: JsonValueSchema,
  correctedAt: IsoInstantSchema,
  reason: z.string().min(1),
});
export type CheckpointPatch = z.infer<typeof CheckpointPatchSchema>;

export const FreshnessOverrideSchema = z.strictObject({
  nodeId: NodeIdSchema,
  fieldPaths: z.array(ContractFieldPathSchema).min(1),
  confirmedAt: IsoInstantSchema,
  reason: z.string().min(1),
  validForAttempt: PositiveIntSchema,
});
export type FreshnessOverride = z.infer<typeof FreshnessOverrideSchema>;
export interface ReplayedCheckpoint {
  readonly nodeId: NodeId;
  readonly taskId: string;
  readonly freshness: FreshnessPolicy;
  readonly provenance: readonly FactProvenance[];
}

export interface FreshnessWalkInput {
  readonly workflowId: string;
  readonly runId: string;
  readonly startAt: NodeId;
  readonly nodes: readonly RuntimeFlowNode[];
  readonly replayed: readonly ReplayedCheckpoint[];
  readonly scheduled: readonly NodeId[];
  readonly now: Date;
  readonly attempt: number;
  readonly overrides?: readonly FreshnessOverride[];
}

export function checkpointLookupKey(
  ...key: [workflowId: string, itemId: string, nodeId: string, attempt: number, claimGeneration: number]
): string {
  const [workflowId, itemId, nodeId, attempt, claimGeneration] = key;
  const base = [workflowId, itemId, nodeId, String(attempt)];
  return [...base, String(PositiveIntSchema.parse(claimGeneration))].join("\u0000");
}

export function checkpointRecordKey(record: RunCheckpointRecord): string {
  return checkpointLookupKey(record.workflowId, record.itemId, record.nodeId, record.attempt, record.claimGeneration);
}
