import { ContinuationRetryOwnerSchema } from "./delegation-contracts.js";
import { RunClaimTokenSchema } from "../../../models/run/worker.js";







import { ParkedWriteResolutionBindingSchema } from "../../../rules/write-safety/write-safety.js";

import { z } from "zod";
import {
  ActorIdSchema,
  CommandIdSchema,
  DiagnosticBundleIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ItemIdSchema,
  NodeIdSchema,
  NonNegativeIntSchema,
  PositiveIntSchema,
  RunIdSchema,
  StartPlanIdSchema,
  WorkerIdSchema,
  WorkflowIdSchema,
  WriteIntentIdSchema,
  WriteAttemptIdSchema,
} from "../../../rules/identity/ids.js";
import { StartPlanRecordSchema } from "../../../models/run/start-plan.js";
import { WorkerPoolRecordSchema } from "../../../models/run/worker-pool.js";
import { PlannedWorkerCountSchema, RunDisplayNameSchema } from "../../../rules/commands/commands.js";
import { CheckpointPatchSchema } from "../../../models/workflow/checkpoint.js";
import { RuntimeConfigClaimTokenSchema } from "../../../models/config/runtime-generation.js";
import { RunEnvelopeSchema } from "../../../models/run/envelope.js";
import {
  RunLifecycleSchema, RunInputStorageSchema, RunPauseOriginSchema, RunRecordSchema, RunStateSchema,
} from "../../../models/run/record.js";
import { RunRecordRefusalSchema } from "../../../models/config/authority.js";
import {
  FailureTerminalizationRequestSchema,
  SuccessTerminalizationRequestSchema,
} from "./run-terminal-contracts.js";
import { RequeueCauseSchema } from "../../../models/run/lifecycle-vocabulary.js";


export class ApplicationAdmissionRefusedError extends Error {
  readonly code = "APPLICATION_ADMISSION_REFUSED";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ApplicationAdmissionRefusedError";
  }
}

export const ApplicationAdmissionHoldSchema = z.strictObject({ commandId: CommandIdSchema,
  runtimeGeneration: PositiveIntSchema, reason: z.enum(["update", "shutdown", "logout"]) });
export const ApplicationAdmissionReleaseSchema = z.strictObject({ commandId: CommandIdSchema,
  runtimeGeneration: PositiveIntSchema, releases: CommandIdSchema });
export const ApplicationAdmissionRequestSchema = z.union([ApplicationAdmissionHoldSchema, ApplicationAdmissionReleaseSchema]);
export type RunAdmission = Readonly<{ state: "open" } | { state: "draining"; commandId: string; hold: "quit" | ApplicationAdmissionHold["reason"] }>;
type ApplicationAdmissionHold = z.infer<typeof ApplicationAdmissionHoldSchema>;

export const CanonicalPauseRequestSchema = z.strictObject({ commandId: CommandIdSchema, runId: RunIdSchema,
  expectedVersion: PositiveIntSchema, origin: RunPauseOriginSchema.optional() });
export const CanonicalAcknowledgePauseRequestSchema = z.strictObject({ commandId: CommandIdSchema, runId: RunIdSchema,
  claim: RunClaimTokenSchema });

export const RunClaimRequestSchema = z.strictObject({
  workflow: WorkflowIdSchema,
  workerId: WorkerIdSchema,
  now: IsoInstantSchema,
  configFingerprint: FingerprintSchema.optional(),
  runtimeConfig: RuntimeConfigClaimTokenSchema.optional(),
}).superRefine((request, context) => {
  const hasFingerprint = request.configFingerprint !== undefined;
  const hasRuntimeConfig = request.runtimeConfig !== undefined;
  if (hasFingerprint !== hasRuntimeConfig) {
    context.addIssue({
      code: "custom",
      path: [hasFingerprint ? "runtimeConfig" : "configFingerprint"],
      message: "production claims bind both boot config fingerprint and active runtime generation",
    });
  }
  if (request.configFingerprint !== undefined
    && request.runtimeConfig !== undefined
    && request.configFingerprint !== request.runtimeConfig.configFingerprint) {
    context.addIssue({
      code: "custom",
      path: ["runtimeConfig", "configFingerprint"],
      message: "runtime generation config fingerprint must equal the worker boot fingerprint",
    });
  }
});

export const RunClaimOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("claimed"), run: RunRecordSchema }),
  z.strictObject({ state: z.literal("idle") }),

  z.strictObject({ state: z.literal("deferred"), nextEligibleAt: IsoInstantSchema }),
]);
export type RunClaimOutcome = z.infer<typeof RunClaimOutcomeSchema>;

export const RunHeartbeatRequestSchema = z.strictObject({
  runId: RunIdSchema,
  claim: RunClaimTokenSchema,
  now: IsoInstantSchema,
});

export const RunHeartbeatOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("renewed"), run: RunRecordSchema }),
  z.strictObject({ state: z.literal("lost"), message: z.string().min(1) }),
]);
export type RunHeartbeatOutcome = z.infer<typeof RunHeartbeatOutcomeSchema>;

export const RunTransitionRequestSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  claim: RunClaimTokenSchema.optional(),
  lifecycle: RunLifecycleSchema,
  now: IsoInstantSchema,
});

export const RunRequeueRequestSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  claim: RunClaimTokenSchema.optional(),
  cause: RequeueCauseSchema,
  notBefore: IsoInstantSchema.optional(),
  now: IsoInstantSchema,
});


export const RunResumeRequestSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  startAt: NodeIdSchema,
  now: IsoInstantSchema,
});


export const RunPriorityBumpRequestSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  now: IsoInstantSchema,
});


export const RunInjectPatchesRequestSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  patches: z.array(CheckpointPatchSchema).min(1),
  now: IsoInstantSchema,
});

export const RunPresentationRequestSchema = z.strictObject({
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  displayName: RunDisplayNameSchema.nullable(),
  now: IsoInstantSchema,
});

export const RunUpdateOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("applied"), run: RunRecordSchema }),
  z.strictObject({
    state: z.literal("conflict"),
    currentVersion: PositiveIntSchema,
    currentState: RunStateSchema,
    message: z.string().min(1),
  }),
]);
export type RunUpdateOutcome = z.infer<typeof RunUpdateOutcomeSchema>;



export const CanonicalCreateRunRequestSchema = z.strictObject({
  commandId: CommandIdSchema,
  code: z.string().min(1),
  matchKey: z.string(),
  workflow: WorkflowIdSchema,
  descriptorVersion: RunEnvelopeSchema.shape.descriptorVersion,
  contractFingerprint: RunEnvelopeSchema.shape.contractFingerprint,
  operationDisplayCapability: RunEnvelopeSchema.shape.operationDisplayCapability,
  operationDisplaySnapshot: RunEnvelopeSchema.shape.operationDisplaySnapshot,
  configFingerprint: RunEnvelopeSchema.shape.configFingerprint,
  configSnapshotId: RunEnvelopeSchema.shape.configSnapshotId,
  resolvedInstance: RunEnvelopeSchema.shape.resolvedInstance,
  requestedInstance: RunEnvelopeSchema.shape.requestedInstance,
  priority: RunEnvelopeSchema.shape.priority,
  shape: RunEnvelopeSchema.shape.shape,
  dryRun: RunEnvelopeSchema.shape.dryRun,
  browserMode: RunEnvelopeSchema.shape.browserMode,
  captureBrowserScreenshots: RunEnvelopeSchema.shape.captureBrowserScreenshots,
  stepOmissions: RunEnvelopeSchema.shape.stepOmissions,
  parent: RunEnvelopeSchema.shape.parent,
  retryOf: RunEnvelopeSchema.shape.retryOf,
  recovery: RunEnvelopeSchema.shape.recovery,
  sourceBound: RunEnvelopeSchema.shape.sourceBound,
  continuation: RunEnvelopeSchema.shape.continuation,
  input: RunInputStorageSchema,
  sessionId: RunRecordSchema.shape.sessionId,
  appVersion: RunRecordSchema.shape.appVersion,
  runtimeConfig: RuntimeConfigClaimTokenSchema,
});

export const CanonicalListRunsRequestSchema = z.strictObject({
  workflow: WorkflowIdSchema.optional(),
  disposition: z.literal("live"),
  limit: PositiveIntSchema.max(1000),
  cursor: z.strictObject({
    generation: NonNegativeIntSchema,
    offset: NonNegativeIntSchema,
    workflow: WorkflowIdSchema.optional(),
    disposition: z.literal("live"),
  }).optional(),
});

export const CanonicalClaimNextRequestSchema = z.strictObject({
  commandId: CommandIdSchema,
  workflow: WorkflowIdSchema,
  workerId: WorkerIdSchema,
  runtimeConfig: RuntimeConfigClaimTokenSchema,
});

const CanonicalVersionIdentityFields = {
  commandId: CommandIdSchema,
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
} as const;

export const CanonicalWriteResolutionTransitionRequestSchema = z.strictObject({
  ...CanonicalVersionIdentityFields,
  lifecycle: z.strictObject({ state: z.literal("queued") }),
  writeResolution: z.discriminatedUnion("kind",[
    z.strictObject({kind:z.literal("operator"),binding:ParkedWriteResolutionBindingSchema}),
    z.strictObject({ kind: z.literal("recheck"), commandId: CommandIdSchema,
      writeIntentId: WriteIntentIdSchema, generation: PositiveIntSchema,
      writeAttemptId: WriteAttemptIdSchema, bindingProofDigest: FingerprintSchema }),
    z.strictObject({kind:z.literal("recovery"),writeIntentId:WriteIntentIdSchema,generation:PositiveIntSchema,
      writeAttemptId:WriteAttemptIdSchema,bindingProofDigest:FingerprintSchema,decision:ParkedWriteResolutionBindingSchema.shape.decision}),
  ]),
  evidenceFingerprint: FingerprintSchema.optional(),
  startAt: NodeIdSchema,
});

export const CancellationSourceSchema = z.strictObject({ commandId: CommandIdSchema, rootRunId: RunIdSchema });

export const CanonicalTransitionRequestSchema = z.union([
  z.strictObject({ ...CanonicalVersionIdentityFields, ocrReviewRevision: PositiveIntSchema, sourceCommandId: CommandIdSchema }),
  CanonicalWriteResolutionTransitionRequestSchema,
  z.strictObject({ ...CanonicalVersionIdentityFields, lifecycle: RunLifecycleSchema,
    cancellationSource: CancellationSourceSchema.optional() }),
  z.strictObject({ ...CanonicalVersionIdentityFields, displayName: RunDisplayNameSchema.nullable() }),
  z.strictObject({ ...CanonicalVersionIdentityFields, priority: z.literal("interactive") }),
]);

export const CanonicalRenewClaimRequestSchema = z.strictObject({
  commandId: CommandIdSchema,
  runId: RunIdSchema,
  claim: RunClaimTokenSchema,
});

export const CanonicalWorkerTransitionRequestSchema = z.strictObject({
  commandId: CommandIdSchema,
  expectedVersion: PositiveIntSchema.optional(),
  evidenceFingerprint: FingerprintSchema.optional(),
  runId: RunIdSchema,
  claim: RunClaimTokenSchema,
  lifecycle: RunLifecycleSchema,
});

export const CanonicalFailureTerminalizeRequestSchema = z.strictObject({
  commandId: CommandIdSchema,
  terminal: FailureTerminalizationRequestSchema,
});

export const CanonicalSuccessTerminalizeRequestSchema = z.strictObject({
  commandId: CommandIdSchema,
  terminal: SuccessTerminalizationRequestSchema,
});

export const CanonicalCancellationTerminalizeRequestSchema = z.strictObject({
  kind: z.literal("cancelled"),
  commandId: CommandIdSchema,
  runId: RunIdSchema,
  expectedVersion: PositiveIntSchema,
  claim: RunClaimTokenSchema,
  endedAt: IsoInstantSchema,
});

export const CanonicalTerminalizeRequestSchema = z.discriminatedUnion("kind", [
  CanonicalCancellationTerminalizeRequestSchema,
  z.strictObject({
    kind: z.literal("failure"),
    commandId: CommandIdSchema,
    terminal: FailureTerminalizationRequestSchema,
  }),
  z.strictObject({
    kind: z.literal("success"),
    commandId: CommandIdSchema,
    terminal: SuccessTerminalizationRequestSchema,
  }),
]);

export const CanonicalRequeueRequestSchema = z.strictObject({
  ...CanonicalVersionIdentityFields,
  claim: RunClaimTokenSchema.optional(),
  cause: RequeueCauseSchema,
  notBefore: IsoInstantSchema.optional(),
});

export const CanonicalRetrySourceRequestSchema = z.strictObject({
  continuationOwner: ContinuationRetryOwnerSchema.optional(),
  sourceCommandId: CommandIdSchema.optional(),
  ...CanonicalVersionIdentityFields,
  runtimeConfig: RuntimeConfigClaimTokenSchema,
  appVersion: RunRecordSchema.shape.appVersion,
});

export const CanonicalRecoverRunRequestSchema = z.strictObject({
  continuationOwner: ContinuationRetryOwnerSchema.optional(),
  sourceCommandId: CommandIdSchema.optional(),
  ...CanonicalVersionIdentityFields,
  runtimeConfig: RuntimeConfigClaimTokenSchema,
  appVersion: RunRecordSchema.shape.appVersion,
});

export const CanonicalDeleteRequestSchema = z.strictObject(CanonicalVersionIdentityFields);

export const CanonicalPurgeRequestSchema = z.strictObject({
  commandId: CommandIdSchema,
  evidenceClass: z.literal("diagnostic-bundle"),
  bundleId: DiagnosticBundleIdSchema,
});

export const CanonicalRunPurgeOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.enum(["purged", "applied-already"]),
    evidenceClass: z.literal("diagnostic-bundle"),
    purged: NonNegativeIntSchema,
  }),
  z.strictObject({ state: z.literal("refused"), refusal: RunRecordRefusalSchema }),
]);

export const RunItemQuerySchema = z.strictObject({
  workflow: WorkflowIdSchema,
  itemId: ItemIdSchema,
});


export const StartPlanConsumeRequestSchema = z.strictObject({
  startPlanId: StartPlanIdSchema,
  expectedVersion: PositiveIntSchema,
  commandId: CommandIdSchema,
  descriptorFingerprint: FingerprintSchema,
  configFingerprint: FingerprintSchema,
  ingressSchemaHash: FingerprintSchema,
  canonicalInputSchemaHash: FingerprintSchema,
  inputFingerprint: FingerprintSchema,
  now: IsoInstantSchema,
});

export const StartPlanConsumeOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("consumed"), plan: StartPlanRecordSchema }),
  z.strictObject({ state: z.literal("already-consumed"), plan: StartPlanRecordSchema }),
  z.strictObject({
    state: z.literal("refused"),
    code: z.enum(["expired", "fingerprint-mismatch", "spent", "version-mismatch"]),
    message: z.string().min(1),
  }),
]);
export type StartPlanConsumeOutcome = z.infer<typeof StartPlanConsumeOutcomeSchema>;


export const WorkerPoolPlanRequestSchema = z.strictObject({
  workflow: WorkflowIdSchema,
  expectedVersion: NonNegativeIntSchema,
  desiredWorkers: PlannedWorkerCountSchema,
  requestedBy: ActorIdSchema,
  now: IsoInstantSchema,
});
export type WorkerPoolPlanRequest = z.infer<typeof WorkerPoolPlanRequestSchema>;

export const WorkerPoolPlanOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("applied"), pool: WorkerPoolRecordSchema }),
  z.strictObject({
    state: z.literal("conflict"),
    currentVersion: NonNegativeIntSchema,
    message: z.string().min(1),
  }),
]);
export type WorkerPoolPlanOutcome = z.infer<typeof WorkerPoolPlanOutcomeSchema>;

export type RunClaimRequest = z.infer<typeof RunClaimRequestSchema>;
export type RunHeartbeatRequest = z.infer<typeof RunHeartbeatRequestSchema>;
export type RunTransitionRequest = z.infer<typeof RunTransitionRequestSchema>;
export type RunRequeueRequest = z.infer<typeof RunRequeueRequestSchema>;
export type RunResumeRequest = z.infer<typeof RunResumeRequestSchema>;
export type RunPresentationRequest = z.infer<typeof RunPresentationRequestSchema>;

