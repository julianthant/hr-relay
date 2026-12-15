import { failureCodeFromTaskCode } from "../failures/error-catalog.js";
import { StartPlanRequestSchema } from "./start-plan.js";
import { ActionConfirmWireSchema, ActionDescriptorWireSchema } from "./actions.js";
import { RunDecisionWireSchema } from "./run-decision.js";
import { FailureCorrectionSchema } from "../workflow/failure-correction.js";
import { FailureDisplaySchema, FailureRetryWireSchema } from "./failure-display.js";
import { FailureResolutionCaptureSchema } from "../trust/failure-resolution.js";
import { z } from "zod";
import {
  DiagnosticBundleIdSchema, ElementIdSchema, ErrorCodeSchema, FailureFingerprintSchema, FailureIdSchema,
  IsoInstantSchema, NodeIdSchema, PageStateIdSchema, RunIdSchema, ScreenIdSchema, TaskIdSchema, TraceIdSchema,
  WorkflowIdSchema, WriteBindingProofIdSchema,
} from "../../rules/identity/ids.js";
import { FailureCauseSchema, RemediationActionSchema, SubjectEvidenceWireSchema, WriteStateSchema, FailureActionOperationSchema } from "../trust/failure.js";
import { NativeRunEventWireSchema } from "./run-detail/timeline.js";
import { refineDecisionActions } from "./run-detail/decision-actions.js";

export const FailureDetailWireSchema = z.strictObject({
  native: NativeRunEventWireSchema.optional(),
  display: FailureDisplaySchema.optional(),
  retry: FailureRetryWireSchema.optional(),
  recovery: z.strictObject({
    correction: FailureCorrectionSchema, expectedVersion: z.number().int().positive(),
    prefill: z.string().min(1).optional(),
    retry: ActionDescriptorWireSchema, confirm: ActionConfirmWireSchema, request: StartPlanRequestSchema,
  }).optional(),
  resolution: z.strictObject({capture:FailureResolutionCaptureSchema}).optional(),
  decision: RunDecisionWireSchema.optional(),
  runId: RunIdSchema,
  failureId: FailureIdSchema,
  traceId: TraceIdSchema,
  attempt: z.number().int().positive(),
  workflowId: WorkflowIdSchema,
  nodeId: NodeIdSchema.optional(),
  taskId: TaskIdSchema.optional(),
  fingerprint: FailureFingerprintSchema,
  code: ErrorCodeSchema,
  summary: z.string().min(1),
  transient: z.boolean(),
  writeState: WriteStateSchema,
  subject: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    z.strictObject({
      state: z.literal("present"),
      expected: SubjectEvidenceWireSchema.optional(),
      observed: SubjectEvidenceWireSchema.optional(),
      proofRef: WriteBindingProofIdSchema.optional(),
    }),
  ]),
  page: z.strictObject({
    screen: ScreenIdSchema.optional(),
    state: PageStateIdSchema.optional(),
    urlRedacted: z.string().min(1).optional(),
    titleRedacted: z.string().min(1).optional(),
  }).optional(),
  action: z.strictObject({
    elementId: ElementIdSchema.optional(),
    operation: FailureActionOperationSchema.optional(),
    sequence: z.number().int().positive().optional(),
  }).optional(),
  causeChain: z.array(FailureCauseSchema).min(1),
  remediation: z.array(RemediationActionSchema).min(1),
  sameFingerprintSeen: z.number().int().positive(),
  diagnosticBundle: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    z.strictObject({ state: z.literal("present"), bundleId: DiagnosticBundleIdSchema }),
  ]),
  occurredAt: IsoInstantSchema,
}).superRefine((failure, context) => {
  const recovery = failure.recovery;
  if (recovery === undefined) return;
  const source = recovery.request.rerunSource;
  if (failure.writeState !== "not-attempted" || failureCodeFromTaskCode(recovery.correction.code) !== failure.code || recovery.correction.nodeId !== failure.nodeId
    || recovery.retry.kind !== "command" || recovery.retry.command !== "retry" || recovery.retry.expectedVersion !== recovery.expectedVersion
    || source?.runId !== failure.runId || source.expectedVersion !== recovery.expectedVersion
    || source.failureCorrection?.failureId !== failure.failureId || source.failureCorrection.inputField !== recovery.correction.inputField
    || recovery.request.workflowId !== failure.workflowId) context.addIssue({ code: "custom", path: ["recovery"], message: "Failure recovery must target this exact failure and revision" });
}).superRefine((failure, context) => {
  const recovery = failure.recovery;
  if (failure.retry !== undefined && (failure.writeState !== "not-attempted" || recovery !== undefined)) {
    context.addIssue({ code: "custom", path: ["retry"], message: "Failure retry requires an unwritten failure without a correction" });
  }
  refineDecisionActions(failure.decision, [...(failure.retry === undefined ? [] : [failure.retry]),
    ...(recovery === undefined ? [] : [recovery.retry])], context, ["decision"]);
  if (failure.sameFingerprintSeen < 1) {
    context.addIssue({
      code: "custom",
      path: ["sameFingerprintSeen"],
      message: "the failure being projected is itself one occurrence; the count cannot be zero",
    });
  }
});
export type FailureDetailWire = z.infer<typeof FailureDetailWireSchema>;
