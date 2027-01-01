import { OcrReviewChangeSchema } from "../ocr/review.js";
import { DecisionAnswerWireSchema, RunDecisionWireSchema } from "./run-decision.js";
import { z } from "zod";
import { ActorIdSchema, CommandIdSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID, NodeIdSchema, NoteIdSchema, RunIdSchema, TraceIdSchema, WorkflowIdSchema, WriteAttemptIdSchema } from "../../rules/identity/ids.js";
import { TimelineCategoryKeySchema } from "../workflow/presentation.js";
import { PanelKindSchema, RecordRevisionSchema, RowRevisionSchema, RunDetailSectionSchema, wireResourceSchema } from "./primitives.js";
import { QueueStatusSchema } from "./projection.js";
import { CaptureListSchema, RunCaptureAvailabilityWireSchema } from "./run-detail/captures.js";
import { FilingAttemptsSchema, refineChildRetryAndFiling } from "./run-detail/filing-attempts.js";
import { IdentityGateDetailWireSchema } from "./run-detail/identity-gate.js";
import { NotePageSchema } from "./run-detail/logs.js";
import { ParkedWriteDetailWireSchema } from "./run-detail/parked-write.js";
import { TimelineWireSchema } from "./run-detail/timeline.js";
import { refineDecisionActions } from "./run-detail/decision-actions.js";
import { OperatorGateResolutionSchema } from "../workflow/gates.js";
import { RunReceiptResultSchema } from "../trust/receipt-vocabulary.js";
import { ReviewPageSchema, PeoplePageSchema } from "./run-review.js";
import { ReceiptSectionSchema, ContextSectionSchema, ContextDataSectionSchema } from "./run-context.js";
import { FailureDetailWireSchema } from "./run-failure.js";
import { RunWorkbookWritesWireSchema } from "./run-workbook-writes.js";

export { ReviewPageSchema, type ReviewPage, OcrCommandResultWireSchema } from "./run-review.js";
export { ContextDataSectionSchema } from "./run-context.js";
export * from "./run-failure.js";
export * from "./run-workbook-writes.js";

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
  claimed: z.literal(true).optional(),
  attempt: z.number().int().positive(),
});

export const GateDecisionWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  z.strictObject({ state: z.literal("open"), gateId: NoteIdSchema, nodeId: NodeIdSchema.optional(), label: z.string().min(1), openedAt: IsoInstantSchema, revision: RecordRevisionSchema, decision: RunDecisionWireSchema.optional() }),
  z.strictObject({ state: z.literal("resolved"), gateId: NoteIdSchema, nodeId: NodeIdSchema.optional(), label: z.string().min(1), resolution: OperatorGateResolutionSchema, resolvedBy: ActorIdSchema, resolvedAt: IsoInstantSchema, revision: RecordRevisionSchema, answer: DecisionAnswerWireSchema.optional() }),
]);

export const OutcomeWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  z.strictObject({
    state: z.literal("terminal"),
    result: RunReceiptResultSchema,
    completedAt: IsoInstantSchema,
    rehearsal: z.literal(true).optional(),
  }).superRefine((outcome, context) => {
    if (outcome.rehearsal === true && outcome.result === "verified-done") {
      context.addIssue({
        code: "custom",
        path: ["result"],
        message: "a rehearsal cannot be verified-done; that result names an independently verified real completion",
      });
    }
  }),
]);
const ContextSummaryWireSchema = z.strictObject({
  dataFacts: z.number().int().nonnegative(),
  evidenceFacts: z.number().int().nonnegative(),
  attempts: z.number().int().positive(),
});

function sectionsCompatible(panelKind: z.infer<typeof PanelKindSchema>, sections: readonly z.infer<typeof RunDetailSectionSchema>[]): boolean {
  if (panelKind === "run" || panelKind === "member") return !sections.includes("review") && !sections.includes("people");
  if (panelKind === "review") return !sections.includes("people");
  return !sections.includes("review");
}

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
    title: z.literal("Run cancelled"),
    at: IsoInstantSchema,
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
  heldBeforeStart: z.strictObject({ queuedAt: IsoInstantSchema, pausedAt: IsoInstantSchema }).optional(),
  captures: RunCaptureAvailabilityWireSchema.optional(),
  omittedSteps: z.array(TimelineCategoryKeySchema).min(1).optional(),
  decision: RunDecisionWireSchema.optional(),
  cancelledSaveSettlement: z.strictObject({
    runId: RunIdSchema, commandId: CommandIdSchema, writeAttemptId: WriteAttemptIdSchema,
    requestedBy: z.literal(LOCAL_OPERATOR_ACTOR_ID), optionId: z.enum(["saved", "not-saved"]),
  }).optional(),
  settledSaveDecisions: z.array(z.strictObject({
    id: z.uuid(), order: z.number().int().positive(),
    decision: RunDecisionWireSchema.refine(decision =>
      (decision.type === "write-parked" || decision.type === "write-unknown") && decision.answer !== undefined),
  })).min(1).optional(),
  availableSections: z.array(RunDetailSectionSchema),
}).superRefine((detail, context) => {
  const owner = detail.timeline.steps?.find(step => step.childWait);
  if (detail.header.claimed && (owner || detail.outcome.state === "terminal"
    || (detail.header.status !== "running" && detail.header.status !== "cancelling"))) {
    context.addIssue({ code: "custom", path: ["header", "claimed"], message: "only a running or cancelling worker can hold a claim without a child wait" });
  }
  if (owner && (detail.outcome.state === "terminal" || detail.header.status !== (owner.state === "blocked" ? "blocked" : "running"))) {
    context.addIssue({ code: "custom", path: ["timeline", "steps"], message: "the child wait must match the live run status" });
  }
}).superRefine((detail, context) => {
  if (detail.cancelledSaveSettlement && (!detail.cancellation || detail.cancelledSaveSettlement.runId !== detail.runId)) {
    context.addIssue({ code: "custom", path: ["cancelledSaveSettlement"], message: "settlement must name this cancelled run" });
  }
  if (detail.cancellation !== undefined && (detail.header.status !== "cancelled"
    || detail.outcome.state !== "terminal" || detail.outcome.result !== "cancelled"
    || detail.outcome.completedAt !== detail.cancellation.at
    || detail.cancellation.requestedBy === "parent" && detail.header.parentRunId === undefined
    || detail.cancellation.outcome !== (detail.cancellation.requestedBy === "parent"
      ? "This run was cancelled when its parent was stopped."
      : detail.cancellation.requestedBy === "operator" ? "You cancelled this run." : "This run was cancelled."))) {
    context.addIssue({ code: "custom", path: ["cancellation"], message: "cancellation requires the cancelled run's recorded time and requester" });
  }
}).superRefine((detail, context) => {
  refineDecisionActions(detail.decision, detail.childRetry === undefined ? [] : [detail.childRetry], context, ["decision"]);
  refineChildRetryAndFiling(detail, context);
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

  if (detail.omittedSteps !== undefined && detail.outcome.state === "terminal" && detail.outcome.result === "verified-done") {
    context.addIssue({
      code: "custom",
      path: ["outcome", "result"],
      message: "a run with an omitted step cannot be verified-done; nothing verified the values typed in its place",
    });
  }
});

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
export type RunDetailWire = z.infer<typeof RunDetailWireSchema>;
export type RunDetailSectionResponse = z.infer<typeof RunDetailSectionResponseSchema>;
