import { RunContinuationSchema } from "./continuation.js";
import { SourceBoundRunSchema } from "./rerun.js";
import { z } from "zod";
import {
  BrowserSystemIdSchema,
  ConfigSnapshotIdSchema,
  DelegationEdgeIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ItemIdSchema,
  NodeIdSchema,
  PositiveIntSchema,
  RunIdSchema,
  TraceIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { CheckpointPatchSchema, FreshnessOverrideSchema } from "../workflow/checkpoint.js";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { StepOmissionsSchema } from "../workflow/step-omission.js";
import { RuntimeInstanceSchema } from "../config/instance.js";
import { RowShapeSchema } from "../workflow/presentation-vocabulary.js";

export type SystemInstance = z.infer<typeof RuntimeInstanceSchema>;

export type RunShape = z.infer<typeof RowShapeSchema>;

export const RunPrioritySchema = z.enum(["interactive", "bulk"]);
export type RunPriority = z.infer<typeof RunPrioritySchema>;

export const BrowserPresentationModeSchema = z.enum(["headless", "headed"]);
export type BrowserPresentationMode = z.infer<typeof BrowserPresentationModeSchema>;

export const InstanceSelectionSchema = z.partialRecord(BrowserSystemIdSchema, RuntimeInstanceSchema);
export type InstanceSelection = z.infer<typeof InstanceSelectionSchema>;

export const RunRecoveryModeSchema = z.enum(["restart-from-start"]);
export type RunRecoveryMode = z.infer<typeof RunRecoveryModeSchema>;

export const RunParentSchema = z.strictObject({
  runId: RunIdSchema,
  tracePrefix: TraceIdSchema,
  edgeId: DelegationEdgeIdSchema,
});
export type RunParent = z.infer<typeof RunParentSchema>;

const RUN_ENVELOPE_SHAPE = {
  runId: RunIdSchema,
  workflow: WorkflowIdSchema,
  itemId: ItemIdSchema,
  traceId: TraceIdSchema,
  descriptorVersion: PositiveIntSchema,
  contractFingerprint: FingerprintSchema,
  buildId: FingerprintSchema,
  operationDisplayCapability: z.enum(["legacy", "complete"]).optional(),
  operationDisplaySnapshot: JsonValueSchema.optional(),
  requestedInstance: InstanceSelectionSchema.optional(),
  resolvedInstance: InstanceSelectionSchema,
  configFingerprint: FingerprintSchema,
  configSnapshotId: ConfigSnapshotIdSchema,
  parent: RunParentSchema.optional(),
  shape: RowShapeSchema,
  priority: RunPrioritySchema,
  dryRun: z.boolean(),
  browserMode: BrowserPresentationModeSchema.optional(),
  captureBrowserScreenshots: z.boolean().optional(),
  stepOmissions: StepOmissionsSchema.optional(),
  recovery: RunRecoveryModeSchema.optional(),
  sourceBound: SourceBoundRunSchema.optional(),
  continuation: RunContinuationSchema.optional(),
  startAt: NodeIdSchema.optional(),
  injected: z.array(CheckpointPatchSchema).min(1).optional(),
  freshnessOverride: z.array(FreshnessOverrideSchema).min(1).optional(),
  retryOf: RunIdSchema.optional(),
  attempt: PositiveIntSchema,
  enqueuedAt: IsoInstantSchema,
};

function refineRunEnvelope(envelope: z.infer<z.ZodObject<Omit<typeof RUN_ENVELOPE_SHAPE, "buildId">>>, context: z.RefinementCtx): void {
  if (envelope.retryOf === envelope.runId) {
    context.addIssue({ code: "custom", path: ["retryOf"], message: "a run cannot be a cross-run retry of itself" });
  }
  if (envelope.parent?.runId === envelope.runId) {
    context.addIssue({ code: "custom", path: ["parent", "runId"], message: "a run cannot be its own parent" });
  }
  for (const [system, requested] of Object.entries(envelope.requestedInstance ?? {})) {
    const resolved = envelope.resolvedInstance[BrowserSystemIdSchema.parse(system)];
    if (resolved === undefined) {
      context.addIssue({
        code: "custom",
        path: ["resolvedInstance", system],
        message: `${system} was requested but enqueue resolved no instance for it`,
      });
      continue;
    }
    if (resolved !== requested) {
      context.addIssue({
        code: "custom",
        path: ["resolvedInstance", system],
        message: `${system} was requested as ${requested} but resolved to ${resolved}`,
      });
    }
  }
  for (const [index, override] of (envelope.freshnessOverride ?? []).entries()) {
    if (override.validForAttempt !== envelope.attempt) {
      context.addIssue({
        code: "custom",
        path: ["freshnessOverride", index, "validForAttempt"],
        message: `freshness override is scoped to attempt ${String(override.validForAttempt)} but this run is attempt ${String(envelope.attempt)}`,
      });
    }
  }
  refinePatches(envelope, context);
}

function refinePatches(envelope: z.infer<z.ZodObject<Omit<typeof RUN_ENVELOPE_SHAPE, "buildId">>>, context: z.RefinementCtx): void {
  if (envelope.injected !== undefined) {
    const seen = new Set<string>();
    for (const [index, patch] of envelope.injected.entries()) {
      const key = `${patch.nodeId}\u0000${patch.fieldPath}`;
      if (seen.has(key)) {
        context.addIssue({
          code: "custom",
          path: ["injected", index],
          message: `two patches target ${patch.nodeId}.${patch.fieldPath}`,
        });
      }
      seen.add(key);
      if (patch.nodeId === envelope.startAt) {
        context.addIssue({
          code: "custom",
          path: ["injected", index, "nodeId"],
          message: `${patch.nodeId} is the entry node and will re-run; only upstream checkpoints may be patched`,
        });
      }
    }
  }
}

export const RunEnvelopeSchema = z.strictObject(RUN_ENVELOPE_SHAPE).superRefine(refineRunEnvelope);
const { buildId: _buildId, ...PREDECESSOR_ENVELOPE_SHAPE } = RUN_ENVELOPE_SHAPE;
export const PredecessorRunEnvelopeSchema = z.union([
  z.strictObject(PREDECESSOR_ENVELOPE_SHAPE).superRefine(refineRunEnvelope),
  RunEnvelopeSchema,
]);
export type RunEnvelope = z.infer<typeof RunEnvelopeSchema>;

export function nextAttemptEnvelope(envelope: RunEnvelope, nextAttempt: number): RunEnvelope {
  const { startAt, injected, freshnessOverride, ...carried } = envelope;
  void startAt;
  void injected;
  void freshnessOverride;
  const advanced = PositiveIntSchema.parse(nextAttempt);
  if (advanced <= carried.attempt) {
    throw new Error(
      `run ${carried.runId} is at attempt ${String(carried.attempt)} and cannot requeue into attempt `
      + `${String(advanced)}; an item's attempt counter only advances`,
    );
  }
  return RunEnvelopeSchema.parse({ ...carried, attempt: advanced });
}
