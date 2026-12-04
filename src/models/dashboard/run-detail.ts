import { failureCodeFromTaskCode } from "../failures/error-catalog.js";
import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, OcrReviewChangeSchema, OcrIdentityHoldSchema } from "../ocr/review.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { StartPlanRequestSchema } from "./start-plan.js";
import { ActionConfirmWireSchema, ActionDescriptorWireSchema } from "./actions.js";
import { DecisionAnswerWireSchema, RunDecisionWireSchema } from "./run-decision.js";
import { FailureCorrectionSchema } from "../workflow/failure-correction.js";
import { OcrReviewCommandRequestSchema, GateCommandRequestSchema, CommandResultSchema, WorkbookRowChoiceTargetSchema, WorkbookReferenceRowChoiceTargetSchema } from "../../rules/commands/commands.js";
import { WorkbookOperationReceiptSchema, WorkbookCellValuesSchema } from "./workbooks.js";
import { FailureDisplaySchema, FailureRetryWireSchema } from "./failure-display.js";
import { FailureResolutionCaptureSchema } from "../trust/failure-resolution.js";
import { z } from "zod";
import {
  ActorIdSchema,
  BrowserSystemIdSchema,
  DiagnosticBundleIdSchema,
  ElementIdSchema,
  ErrorCodeSchema,
  EvidenceRefSchema,
  FailureFingerprintSchema,
  FailureIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  NodeIdSchema,
  PositiveIntSchema,
  NoteIdSchema,
  PageStateIdSchema,
  ProjectionCursorSchema,
  ReviewRecordIdSchema,
  RunIdSchema,
  ScreenIdSchema,
  TaskIdSchema,
  TraceIdSchema,
  WorkflowIdSchema,
  WriteBindingProofIdSchema,
} from "../../rules/identity/ids.js";
import { ContractFieldPathSchema } from "../task/task-contract.js";
import { TimelineCategoryKeySchema } from "../workflow/presentation.js";
import { RunEvidenceReceiptSchema } from "../trust/evidence.js";
import {
  FailureCauseSchema,
  RemediationActionSchema,
  SubjectEvidenceWireSchema,
  WriteStateSchema,
} from "../trust/failure.js";
import {
  PanelKindSchema,
  RecordRevisionSchema,
  RowRevisionSchema,
  RunDetailSectionSchema,
  wireResourceSchema,
} from "./primitives.js";
import { FilingAttemptLinkSchema, QueueStatusSchema } from "./projection.js";
import { CaptureListSchema, RunCaptureAvailabilityWireSchema } from "./run-detail/captures.js";
import { IdentityGateDetailWireSchema } from "./run-detail/identity-gate.js";
import { NotePageSchema, ObservedLogRowWireSchema } from "./run-detail/logs.js";
import { ParkedWriteDetailWireSchema } from "./run-detail/parked-write.js";
import { NativeRunEventWireSchema, TimelineWireSchema, TypedValueMarkSchema } from "./run-detail/timeline.js";
import { refineDecisionActions } from "./run-detail/decision-actions.js";

export * from "./run-detail/captures.js";
export * from "./run-detail/identity-gate.js";
export * from "./run-detail/logs.js";
export * from "./run-detail/parked-write.js";
export {
  NativeRunEventWireSchema,
  TimelineEventWireSchema,
  TimelineNotRunReasonSchema,
  TimelineStepWireSchema,
  timelineEventDuration,
  usesTypedLine,
  type NativeRunEventWire,
  type TimelineDuration,
  type TimelineStepWire,
  type TimelineTypedValuesWire,
  type TimelineUsesTypedWire,
  type TypedValueMark,
} from "./run-detail/timeline.js";

const RunIdentityWireSchema = z.strictObject({
  runId: RunIdSchema,
  parentRunId: RunIdSchema.optional(),
  retryOf: RunIdSchema.optional(),
  traceId: TraceIdSchema,
  workflowId: WorkflowIdSchema,
  workflowUnavailable: z.literal(true).optional(),
  actorId: ActorIdSchema.optional(),
  title: z.string().min(1),
  status: QueueStatusSchema,
  attempt: z.number().int().positive(),
});

/** The `resolved` arm carries the APPROVER: `resolvedBy` is REQUIRED and safe to require, because the arm is newly reachable and no stored record predates the field. */
export const GateDecisionWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  z.strictObject({ state: z.literal("open"), gateId: NoteIdSchema, nodeId: NodeIdSchema.optional(), label: z.string().min(1), openedAt: IsoInstantSchema, revision: RecordRevisionSchema, decision: RunDecisionWireSchema.optional() }),
  z.strictObject({ state: z.literal("resolved"), gateId: NoteIdSchema, nodeId: NodeIdSchema.optional(), label: z.string().min(1), resolution: z.enum(["approved", "rejected"]), resolvedBy: ActorIdSchema, resolvedAt: IsoInstantSchema, revision: RecordRevisionSchema, answer: DecisionAnswerWireSchema.optional() }),
]);
/** A REHEARSAL's terminal outcome: `rehearsal` states that this run's terminal record is a dry-run PREVIEW, so nothing downstream reads it as a completed workflow. */
export const OutcomeWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  z.strictObject({
    state: z.literal("terminal"),
    result: z.enum(["verified-done", "done-with-warnings", "failed", "cancelled", "partial"]),
    completedAt: IsoInstantSchema,
    rehearsal: z.literal(true).optional(),
  }).superRefine((outcome, context) => {
    if (outcome.rehearsal === true && outcome.result === "verified-done") {
      context.addIssue({ code: "custom", path: ["result"],
        message: "a rehearsal cannot be verified-done; that result names an independently verified real completion" });
    }
  }),
]);
const ContextSummaryWireSchema = z.strictObject({
  dataFacts: z.number().int().nonnegative(),
  evidenceFacts: z.number().int().nonnegative(), attempts: z.number().int().positive(),
});
const FilingAttemptsSchema = z.strictObject({
  currentRunId: RunIdSchema, attempts: z.array(FilingAttemptLinkSchema.pick({ runId: true, partitionDay: true, attempt: true, version: true })).min(1), stopAllowed: z.boolean(),
}).refine(({ currentRunId, attempts }) => attempts.at(-1)?.runId === currentRunId
  && new Set(attempts.map(attempt => attempt.runId)).size === attempts.length
  && attempts.every((attempt, index) => index === 0 || attempt.attempt > (attempts[index - 1]?.attempt ?? 0)), "filing attempts must identify the ordered slot history");

function sectionsCompatible(panelKind: z.infer<typeof PanelKindSchema>, sections: readonly z.infer<typeof RunDetailSectionSchema>[]): boolean {
  if (panelKind === "run" || panelKind === "member") return !sections.includes("review") && !sections.includes("people");
  if (panelKind === "review") return !sections.includes("people");
  return !sections.includes("review");
}

/** Every section a panel of this kind may ADVERTISE, derived from the same compatibility rule the wire refinement enforces. */
export function sectionsForPanelKind(
  panelKind: z.infer<typeof PanelKindSchema>,
): readonly z.infer<typeof RunDetailSectionSchema>[] {
  return RunDetailSectionSchema.options.filter((section) => sectionsCompatible(panelKind, [section]));
}

export const RunDetailWireSchema = z.strictObject({
  runId: RunIdSchema,
  rowRevision: RowRevisionSchema,
  panelKind: PanelKindSchema,
  header: RunIdentityWireSchema,
  timeline: TimelineWireSchema,
  gate: GateDecisionWireSchema,
  outcome: OutcomeWireSchema,
  cancellation: z.strictObject({
    title: z.literal("Run cancelled"), at: IsoInstantSchema,
    requestedBy: z.enum(["operator", "parent", "unavailable"]),
    outcome: z.enum(["You cancelled this run.", "This run was cancelled when its parent was stopped.", "This run was cancelled."]),
  }).optional(),
  context: ContextSummaryWireSchema,
  ocrReviewChanges: z.array(OcrReviewChangeSchema).min(1).optional(),
  ocrRecordCount: z.number().int().nonnegative().optional(),
  childRetry: z.strictObject({
    key: z.literal("retry-child"), label: z.literal("Retry"), kind: z.literal("command"), command: z.literal("retry"),
    expectedVersion: RowRevisionSchema, intent: z.literal("neutral"), icon: z.literal("retry"), placement: z.array(z.literal("banner")).length(1),
  }).optional(),
  filingAttempts: FilingAttemptsSchema.optional(),
  pausedAt: IsoInstantSchema.optional(),
  /** A run paused before its first claim has no action rows; its recorded instants stand in for them. */
  heldBeforeStart: z.strictObject({ queuedAt: IsoInstantSchema, pausedAt: IsoInstantSchema }).optional(),
  /** Historical archives may omit captures; every live read emits them. */
  captures: RunCaptureAvailabilityWireSchema.optional(),
    /* The timeline steps this run OMITTED at start, by descriptor key; their typed values are served on each step's `typedValues`. */
  omittedSteps: z.array(TimelineCategoryKeySchema).min(1).optional(),
  decision: RunDecisionWireSchema.optional(),
  settledSaveDecision: RunDecisionWireSchema.refine(decision =>
    (decision.type === "write-parked" || decision.type === "write-unknown") && decision.answer?.evidence !== undefined).optional(),
  availableSections: z.array(RunDetailSectionSchema),
}).superRefine((detail, context) => {
  if (detail.cancellation !== undefined && (detail.header.status !== "cancelled"
    || detail.outcome.state !== "terminal" || detail.outcome.result !== "cancelled"
    || detail.outcome.completedAt !== detail.cancellation.at
    || detail.cancellation.requestedBy === "parent" && detail.header.parentRunId === undefined
    || detail.cancellation.outcome !== (detail.cancellation.requestedBy === "parent"
      ? "This run was cancelled when its parent was stopped."
      : detail.cancellation.requestedBy === "operator" ? "You cancelled this run." : "This run was cancelled."))) {
    context.addIssue({ code: "custom", path: ["cancellation"], message: "cancellation requires the cancelled run's recorded time and requester" });
  }
  refineDecisionActions(detail.decision, detail.childRetry === undefined ? [] : [detail.childRetry], context, ["decision"]);
  if (detail.childRetry !== undefined && (detail.header.parentRunId === undefined || !(detail.header.status === "failed"
    || detail.header.status === "cancelled" && detail.filingAttempts?.currentRunId === detail.runId)
    || detail.childRetry.expectedVersion !== detail.rowRevision)) {
    context.addIssue({ code: "custom", path: ["childRetry"], message: "child retry requires the exact failed run or current stopped filing revision" });
  }
  if (detail.filingAttempts !== undefined && (detail.header.workflowId !== "onbase" || !detail.filingAttempts.attempts.some(attempt =>
    attempt.runId === detail.runId && attempt.version === detail.rowRevision && attempt.attempt === detail.header.attempt))) {
    context.addIssue({ code: "custom", path: ["filingAttempts"], message: "filing history must include the exact selected attempt" });
  }
  if (detail.runId !== detail.header.runId) {
    context.addIssue({ code: "custom", path: ["header", "runId"], message: "run detail and header identities must match" });
  }
  if (new Set(detail.availableSections).size !== detail.availableSections.length) {
    context.addIssue({ code: "custom", path: ["availableSections"], message: "available sections must be unique" });
  }
  if (!sectionsCompatible(detail.panelKind, detail.availableSections)) {
    context.addIssue({ code: "custom", path: ["availableSections"], message: `sections are incompatible with ${detail.panelKind} panel` });
  }
  if (detail.outcome.state === "terminal" && detail.gate.state === "open") {
    context.addIssue({ code: "custom", path: ["gate"], message: "terminal detail cannot retain an open gate" });
  }
    /* A run that read a step from an operator's form is not a verified completion, exactly as a rehearsal is not; structural, so no producer can serve the two together. */
  if (detail.omittedSteps !== undefined && detail.outcome.state === "terminal" && detail.outcome.result === "verified-done") {
    context.addIssue({ code: "custom", path: ["outcome", "result"],
      message: "a run with an omitted step cannot be verified-done; nothing verified the values typed in its place" });
  }
});
const ReviewRecordWireSchema = z.strictObject({
  recordId: ReviewRecordIdSchema,
  runId: RunIdSchema,
  recordRevision: RecordRevisionSchema,
  label: z.string().min(1),
  state: z.enum(["pending", "accepted", "rejected", "failed"]),
  evidence: z.array(EvidenceRefSchema),
});
export const ReviewPageSchema = z.strictObject({
  runId: RunIdSchema,
  records: z.array(ReviewRecordWireSchema),
  ocr: z.strictObject({ revision: OcrReviewRevisionSchema, digest: FingerprintSchema,
    approvedSnapshots: z.array(OcrApprovedSnapshotSchema), invalidatedCorrections: z.array(OcrReviewChangeSchema).min(1).optional(),
    /** One entry per record with no asserted identity, naming why the lookup did not assert it. */
    identityHolds: z.array(OcrIdentityHoldSchema),
    editing: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("available"), runVersion: RowRevisionSchema }),
      z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["approved", "run-busy", "retained-workflow"]) }),
    ]),
    approval: GateCommandRequestSchema.shape.target.optional(),
  }).optional(),
}).superRefine((page, context) => {
  if (page.records.some(({ runId }) => runId !== page.runId)) context.addIssue({ code: "custom", path: ["records"], message: "review record run identities must match page" });
  if (page.ocr !== undefined && page.ocr.revision.sourceRunId !== page.runId) context.addIssue({ code: "custom", message: "OCR review must belong to the requested run" });
  if (page.ocr?.approval !== undefined && (page.ocr.approval.runId !== page.runId || page.ocr.approval.gateId !== "approve-records"
    || page.ocr.editing?.state !== "available" || page.ocr.approval.expectedVersion.valueOf() !== page.ocr.editing.runVersion.valueOf())) {
    context.addIssue({ code: "custom", message: "OCR approval must match the editable run authority" });
  }
  if (page.ocr?.editing?.state === "available" && page.ocr.approvedSnapshots.length > 0) {
    context.addIssue({ code: "custom", message: "Approved OCR records are read-only" });
  }
  const ids = page.records.map(({ recordId }) => recordId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["records"], message: "review record ids must be unique" });
});

export type ReviewPage = z.infer<typeof ReviewPageSchema>;

export const OcrCommandResultWireSchema = z.union([
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("recorded"), request: z.union([OcrReviewCommandRequestSchema, GateCommandRequestSchema]), result: CommandResultSchema }),
]);

const PeopleMemberWireSchema = z.strictObject({
  runId: RunIdSchema,
  parentRunId: RunIdSchema,
  rowRevision: RowRevisionSchema,
  label: z.string().min(1),
  status: QueueStatusSchema,
});
const PeoplePageSchema = z.strictObject({
  parentRunId: RunIdSchema,
  members: z.array(PeopleMemberWireSchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: ProjectionCursorSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.literal("end-of-page") }),
  ]),
}).superRefine((page, context) => {
  if (page.members.some(({ parentRunId }) => parentRunId !== page.parentRunId)) context.addIssue({ code: "custom", path: ["members"], message: "member parent identities must match page" });
  const ids = page.members.map(({ runId }) => runId);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path: ["members"], message: "member run ids must be unique" });
  if (page.total < page.members.length) context.addIssue({ code: "custom", path: ["total"], message: "people total cannot be smaller than the page" });
});

const ContextSectionSchema = z.strictObject({
  runId: RunIdSchema,
  entries: z.array(z.strictObject({ label: z.string().min(1), valueRedacted: z.string().min(1) })),
});

const ContextDataCoordinateSchema = z.strictObject({ nodeId: NodeIdSchema, fieldPath: ContractFieldPathSchema });
const ContextDataCheckpointSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    runId: RunIdSchema,
    attempt: PositiveIntSchema,
    claimGeneration: PositiveIntSchema.optional(),
    descriptorVersion: PositiveIntSchema,
    contractFingerprint: FingerprintSchema,
    schemaHash: FingerprintSchema,
    writtenAt: IsoInstantSchema,
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.enum(["no-checkpoint-for-run", "field-not-recorded"]) }),
  z.strictObject({
    state: z.literal("malformed"),
    reason: z.enum(["checkpoint-identity-mismatch", "descriptor-mismatch", "output-schema-mismatch"]),
  }),
]);

/** WHERE a ledger value came from: the step that recorded it, whether it READ or WROTE it, and the system against it; every leaf is DECLARED, not sniffed. */
const ContextDataOriginSchema = z.strictObject({
  nodeId: NodeIdSchema,
  /** The node's display label — what the timeline calls the same step. */
  step: z.string().min(1),
  dir: z.enum(["read", "write"]),
  system: BrowserSystemIdSchema.optional(),
});

/** The REUSE bound this value is recorded under — `maxAge` and `override` from the producing read contract's own policy, resolved at this entry's exact field path. */
const ContextDataFreshnessSchema = z.strictObject({
  maxAge: z.union([z.number().int().nonnegative(), z.literal("unbounded")]),
  override: z.enum(["forbidden", "audited"]),
  feeds: z.array(z.strictObject({ nodeId: NodeIdSchema, label: z.string().min(1) })),
});

export const ContextDataSectionSchema = z.strictObject({
  runId: RunIdSchema,
  state: z.enum(["available", "archived", "deleted", "unavailable"]),
  reason: z.enum(["descriptor-unavailable", "descriptor-mismatch", "checkpoint-reader-unavailable"]).optional(),
  entries: z.array(z.strictObject({
    label: z.string().min(1),
    valueRedacted: z.string().min(1),
    coordinate: ContextDataCoordinateSchema,
    checkpoint: ContextDataCheckpointSchema,
    valueState: z.enum(["present", "absent", "redacted", "malformed"]),
    observedAt: IsoInstantSchema.optional(),
    source: z.enum(["live", "derived", "operator"]).optional(),
    correctedAt: IsoInstantSchema.optional(),
    assertedStep: TimelineCategoryKeySchema.optional(),
    typedMark: TypedValueMarkSchema.optional(),
    origin: ContextDataOriginSchema.optional(),
    freshness: ContextDataFreshnessSchema.optional(),
  })),
  /** The run's recorded read/write facts, including fields without a checkpoint or edit declaration. */
  observations: z.array(ObservedLogRowWireSchema).optional(),
}).superRefine((payload, context) => {
  if ((payload.state === "deleted" || payload.state === "unavailable") && payload.entries.length > 0) {
    context.addIssue({ code: "custom", path: ["entries"], message: "deleted or unavailable context data cannot claim checkpoint values" });
  }
  if (payload.state === "deleted" && payload.observations !== undefined && payload.observations.length > 0) {
    context.addIssue({ code: "custom", path: ["observations"], message: "deleted context data cannot claim retained observations" });
  }
  if (payload.state === "unavailable" && payload.reason === undefined) {
    context.addIssue({ code: "custom", path: ["reason"], message: "unavailable context data names why it cannot be read" });
  }
  if (payload.state !== "unavailable" && payload.reason !== undefined) {
    context.addIssue({ code: "custom", path: ["reason"], message: "only unavailable context data carries a reason" });
  }
  payload.entries.forEach((entry, index) => {
    if (entry.checkpoint.state === "malformed" && entry.valueState !== "malformed") {
      context.addIssue({ code: "custom", path: ["entries", index, "valueState"], message: "malformed checkpoint values stay unprojected" });
    }
    if (entry.checkpoint.state === "absent" && entry.valueState !== "absent") {
      context.addIssue({ code: "custom", path: ["entries", index, "valueState"], message: "a missing checkpoint cannot provide a value" });
    }
    if (entry.checkpoint.state === "present" && entry.checkpoint.runId !== payload.runId) {
      context.addIssue({ code: "custom", path: ["entries", index, "checkpoint", "runId"], message: "checkpoint belongs to another source run" });
    }
    if (entry.assertedStep !== undefined && (entry.source === "live" || entry.source === "derived")) {
      context.addIssue({
        code: "custom",
        path: [index, "assertedStep"],
        message: `an asserted value is operator-sourced; a ${entry.source} leaf never names an omitted step`,
      });
    }
    if (entry.source === "operator" && entry.correctedAt === undefined && entry.assertedStep === undefined) {
      context.addIssue({
        code: "custom",
        path: [index, "assertedStep"],
        message: "an operator-sourced value is either a correction or an assertion; without `correctedAt` it must name the omitted step it was asserted for",
      });
    }
    if (entry.typedMark !== undefined && entry.assertedStep === undefined) {
      context.addIssue({ code: "custom", path: [index, "typedMark"], message: "only a value asserted for a typed step carries a typed mark" });
    }
    if (entry.freshness !== undefined && entry.origin === undefined) {
      context.addIssue({
        code: "custom",
        path: [index, "freshness"],
        message: "a freshness bound is the producing step's declaration; it cannot be served without an origin",
      });
    }
  });
});

/** The receipt section serves the WHOLE receipt rather than a pointer: redaction is at capture time, so every value already carries its own classification and transform. */
const ReceiptSectionSchema = RunEvidenceReceiptSchema;

/** The failure section serves CONTENT, not a pointer; every field below is one the schema itself made display-safe. */
export const FailureDetailWireSchema = z.strictObject({
  native: NativeRunEventWireSchema.optional(),
  display: FailureDisplaySchema.optional(),
  retry: FailureRetryWireSchema.optional(),
  recovery: z.strictObject({
    correction: FailureCorrectionSchema, expectedVersion: z.number().int().positive(),
    /* The rejected value; served only when the correction is declared display-safe. */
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
    /* The write-state sentence renders UNCONDITIONALLY in the stream — what this run left behind is the difference between a safe retry and a duplicate termination. */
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
    operation: z.enum(["goto", "wait", "read", "fill", "click", "choose", "commit"]).optional(),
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
  if (recovery !== undefined) {
    const source = recovery.request.rerunSource;
    if (failure.writeState !== "not-attempted" || failureCodeFromTaskCode(recovery.correction.code) !== failure.code || recovery.correction.nodeId !== failure.nodeId
      || recovery.retry.kind !== "command" || recovery.retry.command !== "retry" || recovery.retry.expectedVersion !== recovery.expectedVersion
      || source?.runId !== failure.runId || source.expectedVersion !== recovery.expectedVersion
      || source.failureCorrection?.failureId !== failure.failureId || source.failureCorrection.inputField !== recovery.correction.inputField
      || recovery.request.workflowId !== failure.workflowId) context.addIssue({ code: "custom", path: ["recovery"], message: "Failure recovery must target this exact failure and revision" });
  }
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

export const WorkbookReferenceRowCandidateWireSchema = z.strictObject({
  sheetId: z.string().min(1), rowId: z.string().min(1), label: z.string().min(1),
  referenceDigest: FingerprintSchema.optional(), workbookVersion: PositiveIntSchema.optional(),
  values: z.array(z.strictObject({ fieldId: WorkbookCellValuesSchema.keyType, value: WorkbookCellValuesSchema.valueType })).min(1),
}).refine(candidate => new Set(candidate.values.map(cell => cell.fieldId)).size === candidate.values.length,
  "reference candidate fields must be unique")
  .refine(candidate => (candidate.referenceDigest === undefined) === (candidate.workbookVersion === undefined),
    "a cross-source candidate names its captured reference and revision together");

export const RunWorkbookReferenceChoiceWireSchema = z.strictObject({
  native: NativeRunEventWireSchema,
  libraryId: z.string().min(1), typeId: z.string().min(1), referenceDigest: FingerprintSchema,
  key: z.string().min(1), reason: z.enum(["row-missing", "row-ambiguous"]),
  resolution: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unavailable"), code: z.literal("WORKBOOK_ROW_CHOICE_UNAVAILABLE"), candidates: z.tuple([]) }),
    z.strictObject({ state: z.literal("available"), target: WorkbookReferenceRowChoiceTargetSchema,
      action: ActionDescriptorWireSchema, candidates: z.array(WorkbookReferenceRowCandidateWireSchema).min(1), decision: RunDecisionWireSchema.optional() }),
    z.strictObject({ state: z.literal("resolved"), workbookVersion: z.number().int().positive(), resolvedAt: IsoInstantSchema,
      selected: WorkbookReferenceRowCandidateWireSchema, answer: DecisionAnswerWireSchema.optional() }),
  ]),
}).superRefine((choice, ctx) => {
  const resolution = choice.resolution;
  if (resolution.state !== "available") return;
  const { target, action, candidates } = resolution;
  refineDecisionActions(resolution.decision, [action], ctx, ["resolution", "decision"]);
  if (target.libraryId !== choice.libraryId || target.typeId !== choice.typeId || target.referenceDigest !== choice.referenceDigest
    || target.key !== choice.key || action.kind !== "command" || action.command !== "resolve-workbook-reference-row"
    || action.expectedVersion !== target.expectedVersion || action.referenceTarget === undefined
    || canonicalJsonStringify(action.referenceTarget) !== canonicalJsonStringify(target)
    || new Set(candidates.map(candidate => JSON.stringify([candidate.referenceDigest ?? choice.referenceDigest, candidate.sheetId, candidate.rowId]))).size !== candidates.length) {
    ctx.addIssue({ code: "custom", message: "reference choices must preserve exact captured reference, target and candidate membership" });
  }
});
export type RunWorkbookReferenceChoiceWire = z.infer<typeof RunWorkbookReferenceChoiceWireSchema>;

export const RunWorkbookWritesWireSchema = z.strictObject({ runId: RunIdSchema,
  referenceChoices: z.array(RunWorkbookReferenceChoiceWireSchema).optional(), operations: z.array(z.strictObject({
  receipt: WorkbookOperationReceiptSchema, native: NativeRunEventWireSchema,
  resolution: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("not-required") }),
    z.strictObject({ state: z.literal("resolved"), answer: DecisionAnswerWireSchema.optional() }),
    z.strictObject({ state: z.literal("unavailable"), code: z.literal("WORKBOOK_ROW_CHOICE_UNAVAILABLE") }),
    z.strictObject({ state: z.literal("available"), target: WorkbookRowChoiceTargetSchema, action: ActionDescriptorWireSchema,
      candidates: z.array(z.strictObject({ sheetId: z.string().min(1), rowId: z.string().min(1), label: z.string().min(1) })).min(1),
      decision: RunDecisionWireSchema.optional() }),
  ]),
})) }).superRefine((section, ctx) => {
  const references = section.referenceChoices ?? [];
  if (new Set(references.map(choice => JSON.stringify([choice.typeId, choice.key]))).size !== references.length
    || references.some(choice => choice.native.runId !== section.runId
      || choice.resolution.state === "available" && choice.resolution.target.runId !== section.runId
      || references.some(other => other.typeId === choice.typeId
        && (other.libraryId !== choice.libraryId || other.referenceDigest !== choice.referenceDigest)))) {
    ctx.addIssue({ code: "custom", message: "reference choices must preserve exact run and type membership" });
  }
  const ids = new Set<string>();
  for (const operation of section.operations) {
    const { receipt, native, resolution } = operation;
    const key = JSON.stringify([receipt.libraryId, receipt.operationId]);
    if (ids.has(key) || native.runId !== section.runId || (receipt.source.kind !== "run" && receipt.source.kind !== "run-reference") || receipt.source.runId !== section.runId) {
      ctx.addIssue({ code: "custom", message: "workbook writes must preserve exact run and operation membership" });
    }
    ids.add(key);
    if ((resolution.state === "not-required") !== (receipt.state !== "resolve-required")) {
      ctx.addIssue({ code: "custom", message: "workbook receipt and resolution states must agree" });
    }
    if (resolution.state === "available" && (receipt.state !== "resolve-required" || resolution.target.runId !== section.runId
      || resolution.target.libraryId !== receipt.libraryId || resolution.target.operationId !== receipt.operationId
      || resolution.target.receiptDigest !== sha256Hex(canonicalJsonStringify(receipt))
      || resolution.action.kind !== "command" || resolution.action.command !== "resolve-workbook-row"
      || resolution.action.workbookTarget === undefined
      || canonicalJsonStringify(resolution.action.workbookTarget) !== canonicalJsonStringify(resolution.target))) {
      ctx.addIssue({ code: "custom", message: "workbook row choice must target its retained receipt" });
    }
    if (resolution.state === "available") refineDecisionActions(resolution.decision, [resolution.action], ctx, ["operations", "resolution", "decision"]);
  }
});
export type RunWorkbookWritesWire = z.infer<typeof RunWorkbookWritesWireSchema>;

export const RunDetailSectionResponseSchema = z.discriminatedUnion("section", [
  z.strictObject({ section: z.literal("workbook-writes"), payload: RunWorkbookWritesWireSchema }),
  z.strictObject({ section: z.literal("logs"), payload: NotePageSchema }),
  z.strictObject({ section: z.literal("receipt"), payload: wireResourceSchema(ReceiptSectionSchema) }),
  z.strictObject({ section: z.literal("review"), payload: ReviewPageSchema }),
  z.strictObject({ section: z.literal("people"), payload: PeoplePageSchema }),
  z.strictObject({ section: z.literal("context-data"), payload: ContextDataSectionSchema }),
  z.strictObject({ section: z.literal("context-evidence"), payload: ContextSectionSchema }),
  z.strictObject({ section: z.literal("context-attempts"), payload: ContextSectionSchema }),
  z.strictObject({ section: z.literal("failure"), payload: wireResourceSchema(FailureDetailWireSchema) }),
  z.strictObject({ section: z.literal("captures"), payload: CaptureListSchema }),
  z.strictObject({ section: z.literal("parked-write"), payload: ParkedWriteDetailWireSchema }),
  z.strictObject({ section: z.literal("identity-gate"), payload: wireResourceSchema(IdentityGateDetailWireSchema) }),
]);

export type FailureDetailWire = z.infer<typeof FailureDetailWireSchema>;
export type RunDetailWire = z.infer<typeof RunDetailWireSchema>;
export type RunDetailSectionResponse = z.infer<typeof RunDetailSectionResponseSchema>;
