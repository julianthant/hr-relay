import { QueueParentSchema } from "./queue-parent.js";
import { ApplicationPauseStateSchema } from "./application-lifecycle.js";
import { BasicRunCommandKindSchema } from "../run/lifecycle-command.js";
import { DelegatedRecordRefSchema } from "../workflow/delegated-record.js";
import { RunPauseSchema } from "../run/record.js";
import { ErrorCatalogCodeSchema } from "../failures/error-catalog.js";
import { PreflightRefusalCodeSchema } from "../preflight/preflight-contract.js";
import { z } from "zod";
import { WorkerPoolMemberSchema, WorkerSlotRecordSchema } from "../run/worker-slot.js";
import {
  WorkerSetupRefusalCodeSchema, WorkerWaitActivitySchema, WorkerDirectiveSchema, WorkerStandingPhaseSchema,
} from "../run/worker-control.js";
import { ActionDescriptorWireSchema } from "./actions.js";
import { RunSessionOriginSchema } from "../run/session.js";
import { WorkerBrowserRequirementsWireSchema, WorkerBrowserWireSchema } from "./worker-browser.js";
import {
  ActorIdSchema,
  BrowserSystemIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ItemIdSchema,
  NodeIdSchema,
  TaskIdSchema,
  LocalDateSchema,
  PositiveIntSchema,
  ProjectionCursorSchema,
  RunIdSchema,
  TraceIdSchema,
  WorkerIdSchema,
  WorkflowIdSchema,
  RunSessionIdSchema,
} from "../../rules/identity/ids.js";
import {
  PanelKindSchema, ProjectionGenerationSchema, RowRevisionSchema, RunAppVersionSchema,
  RunDetailSectionSchema, RunStepStateSchema,
} from "./primitives.js";
import { RunPrioritySchema } from "../run/envelope.js";
import { RuntimeInstanceSchema } from "../config/instance.js";
import { RunOutcomeSchema } from "../run/lifecycle-vocabulary.js";
import { RunOutcomeToneSchema, RowShapeSchema } from "../workflow/presentation-vocabulary.js";
export const ResolvedInstanceSchema = z.strictObject({
  system: BrowserSystemIdSchema,
  instance: RuntimeInstanceSchema,
});

export const QueueStatusSchema = z.enum([
  "queued", "running", "cancelling", "blocked", "awaiting-approval", "done", "failed", "interrupted", "cancelled", "partial",
]);

const PipelineStepWireSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string().min(1),
  state: RunStepStateSchema,
  durationSec: z.number().int().nonnegative().optional(),
  executions: z.number().int().min(2).optional(),
});

const RunFactWireSchema = z.strictObject({
  label: z.string().min(1),
  value: z.string().min(1),
});

const LinkedRunWireSchema = z.strictObject({
  runId: RunIdSchema,
  partitionDay: LocalDateSchema,
  workflowId: WorkflowIdSchema,
  label: z.string().min(1),
  panelKind: PanelKindSchema,
  status: QueueStatusSchema,
});

export const QueueParentWireSchema = QueueParentSchema.extend({
  ...LinkedRunWireSchema.shape,
  title: z.string().min(1),
  filing: z.strictObject({ rootWorkflowId: WorkflowIdSchema }).optional(),
});

export const QueueMemberTargetSchema = z.discriminatedUnion("section", [
  LinkedRunWireSchema.extend({ section: z.literal("logs") }),
  LinkedRunWireSchema.extend({ section: z.literal("review"), record: DelegatedRecordRefSchema }),
]);
export const FilingAttemptLinkSchema = LinkedRunWireSchema.extend({
  section: z.literal("logs"), label: z.literal("OnBase Emergency Contact"), attempt: PositiveIntSchema, version: RowRevisionSchema,
});
const MemberFilingSchema = z.strictObject({
  state: z.enum(["queued", "filing", "retry-queued", "retrying", "failed", "review", "verification", "cancelled", "filed", "filed-after-stop", "previewed"]),
  saveLabel: z.enum(["Saved", "Already present", "Save previewed"]).optional(),
  current: FilingAttemptLinkSchema,
});
const MemberPresentationFields = {
  title: z.string().min(1), status: QueueStatusSchema,
  statusLabel: z.enum(["Done", "Running", "Reading", "Looking up", "Verified", "Needs lookup", "Needs review", "Ready", "Saved", "Saving", "Previewing", "Previewed", "Not approved", "Failed", "Blocked", "Interrupted", "Cancelled", "Skipped", "Done outside Relay"]),
  childRunIds: z.array(RunIdSchema), target: QueueMemberTargetSchema,
};
export const QueueRecordMemberSchema = z.strictObject({
  kind: z.literal("record"), record: DelegatedRecordRefSchema, ...MemberPresentationFields, filing: MemberFilingSchema.optional(),
}).superRefine((member, context) => {
  if (new Set(member.childRunIds).size !== member.childRunIds.length
    || member.filing !== undefined && !member.childRunIds.includes(member.filing.current.runId)
    || member.target.section === "review" && (member.target.runId !== member.record.runId
      || member.target.record.runId !== member.record.runId || member.target.record.recordId !== member.record.recordId)
    || member.target.section === "logs" && member.target.runId !== member.record.runId && !member.childRunIds.includes(member.target.runId)) {
    context.addIssue({ code: "custom", message: "record member target must retain its owner, record and child membership" });
  }
});
const QueueReadingMemberSchema = z.strictObject({
  kind: z.literal("reading"), ownerRunId: RunIdSchema, ...MemberPresentationFields,
}).superRefine((member, context) => {
  if (new Set(member.childRunIds).size !== member.childRunIds.length
    || member.target.section !== "logs" || member.target.runId !== member.ownerRunId) {
    context.addIssue({ code: "custom", message: "reading member must target its exact source run" });
  }
});
const QueuePageFailureMemberSchema = z.strictObject({
  kind: z.literal("page-failure"), ownerRunId: RunIdSchema, sourcePage: z.number().int().positive(),
  ...MemberPresentationFields, status: z.literal("failed"),
}).superRefine((member, context) => {
  if (new Set(member.childRunIds).size !== member.childRunIds.length
    || member.target.section !== "logs" || !member.childRunIds.includes(member.target.runId)) {
    context.addIssue({ code: "custom", message: "failed page must target its exact child history" });
  }
});
export const QueueMemberSelectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: QueueRecordMemberSchema.shape.kind, record: QueueRecordMemberSchema.shape.record }),
  z.strictObject({ kind: QueueReadingMemberSchema.shape.kind, ownerRunId: QueueReadingMemberSchema.shape.ownerRunId }),
  z.strictObject({ kind: QueuePageFailureMemberSchema.shape.kind, ownerRunId: QueuePageFailureMemberSchema.shape.ownerRunId,
    sourcePage: QueuePageFailureMemberSchema.shape.sourcePage }),
]);
export type QueueMemberSelection = z.infer<typeof QueueMemberSelectionSchema>;
export const QueueRecordMembersSchema = z.strictObject({
  members: z.array(z.discriminatedUnion("kind", [QueueRecordMemberSchema, QueueReadingMemberSchema, QueuePageFailureMemberSchema])),
  runIds: z.array(RunIdSchema),
}).superRefine((presentation, context) => {
  const ids = new Set(presentation.runIds);
  const keys = presentation.members.map(member => member.kind === "record" ? `${member.record.runId}/${member.record.recordId}`
    : member.kind === "reading" ? `reading/${member.ownerRunId}` : `page/${member.ownerRunId}/${member.sourcePage}`);
  if (ids.size !== presentation.runIds.length || new Set(keys).size !== keys.length
    || presentation.members.some(member => member.childRunIds.some(runId => !ids.has(runId)))) {
    context.addIssue({ code: "custom", message: "record presentation must retain distinct rows and complete child membership" });
  }
});
export type QueueRecordMembers = z.infer<typeof QueueRecordMembersSchema>;
export type QueueRecordMember = QueueRecordMembers["members"][number];
export type QueueMemberTarget = z.infer<typeof QueueMemberTargetSchema>;

const QueueSessionWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), sessionId: RunSessionIdSchema,
    itemScope: z.enum(["workflow", "session"]),
    presentation: z.strictObject({ layout: z.enum(["items", "batch"]), groupInQueue: z.boolean(), version: PositiveIntSchema, startedAt: IsoInstantSchema }).optional(),
    origin: RunSessionOriginSchema.optional(),
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);

export const RunWarningsWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    count: PositiveIntSchema,
    first: z.string().min(1),
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);

export const QueueBusinessOutcomeSchema = z.strictObject({
  label: z.string().min(1),
  tone: RunOutcomeToneSchema,
});
export type QueueBusinessOutcome = z.infer<typeof QueueBusinessOutcomeSchema>;

export const StepInterruptWireSchema = z.strictObject({
  action: z.enum(["pause", "stop"]),
  step: z.enum(["cancel", "finish-write"]),
});
export type StepInterruptWire = z.infer<typeof StepInterruptWireSchema>;

export const QUEUE_NOT_STARTING_NO_WORKER = Object.freeze({
  code: "NO_WORKER",
  summary: "No worker is running for this workflow.",
} as const);
export const QueueNotStartingWireSchema = z.union([
  z.strictObject({
    code: z.literal(QUEUE_NOT_STARTING_NO_WORKER.code),
    summary: z.literal(QUEUE_NOT_STARTING_NO_WORKER.summary),
  }),
  z.strictObject({
    code: z.union([PreflightRefusalCodeSchema, WorkerSetupRefusalCodeSchema]),
    summary: z.string().min(1).max(4096),
  }),
]);

export const UNAVAILABLE_WORKFLOW_LABEL = "Unavailable workflow";
export const UNAVAILABLE_WORKFLOW_ID = WorkflowIdSchema.parse("unavailable-workflow");

const QueueBaseFields = {
  runId: RunIdSchema,
  itemId: ItemIdSchema,
  workflowId: WorkflowIdSchema,
  workflowUnavailable: z.literal(true).optional(),
  traceId: TraceIdSchema,
  attempt: z.number().int().positive(),
  parent: QueueParentWireSchema.nullable(),
  actorId: ActorIdSchema.optional(),
  startedBy: z.strictObject({ kind: z.literal("assistant"), readOnly: z.boolean() }).optional(),
  appVersion: RunAppVersionSchema,
  descriptorVersion: PositiveIntSchema,
  descriptorHash: FingerprintSchema,
  configFingerprint: FingerprintSchema,
  resolvedInstances: z.array(ResolvedInstanceSchema),
  dryRun: z.boolean(),
  pause: RunPauseSchema.optional(),
  pauseControl: z.strictObject({ state: z.enum([...ApplicationPauseStateSchema.options, "unavailable"]),
    expectedVersion: PositiveIntSchema, command: BasicRunCommandKindSchema.extract(["pause", "resume"]).optional() }).optional(),
  interrupt: StepInterruptWireSchema.optional(),
  priority: RunPrioritySchema,
  runNumber: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: PositiveIntSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  linkedRuns: z.array(LinkedRunWireSchema),
  facts: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.array(RunFactWireSchema).min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  startedAt: IsoInstantSchema,
  updatedAt: IsoInstantSchema,
  endedAt: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  gateOpenedAt: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  title: z.string().min(1),
  displayName: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  subtitle: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  status: QueueStatusSchema,
  notStarting: QueueNotStartingWireSchema.optional(),
  operatorWait: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), kind: z.literal("duo"), system: BrowserSystemIdSchema, since: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent") }),
  ]),
  cancelledBy: z.enum(["operator", "logout", "stale-queue", "sign-in-hold"]).optional(),
  outcome: QueueBusinessOutcomeSchema.optional(),
  liveMessage: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  warnings: RunWarningsWireSchema,
  pipeline: z.array(PipelineStepWireSchema),
  panelKind: PanelKindSchema,
  availableSections: z.array(RunDetailSectionSchema),
  actions: z.array(ActionDescriptorWireSchema),
  rowRevision: RowRevisionSchema,
} as const;

export const TERMINAL_QUEUE_STATUSES: ReadonlySet<z.infer<typeof QueueStatusSchema>> =
  new Set(["done", "failed", "interrupted", "cancelled", "partial"]);

export function isTerminalQueueStatus(status: string): boolean {
  return TERMINAL_QUEUE_STATUSES.has(QueueStatusSchema.parse(status));
}

function refineEndedAt(
  surface: { status: z.infer<typeof QueueStatusSchema>; endedAt: { state: "present" | "absent" } },
  context: z.RefinementCtx,
): void {
  if (!TERMINAL_QUEUE_STATUSES.has(surface.status) && surface.endedAt.state === "present") {
    context.addIssue({
      code: "custom",
      path: ["endedAt"],
      message: `a ${surface.status} run has not ended and cannot carry a terminal instant`,
    });
  }
}

function refineGateOpenedAt(
  surface: {
    status: z.infer<typeof QueueStatusSchema>;
    gateOpenedAt: { state: "present" | "absent" };
  },
  context: z.RefinementCtx,
): void {
  if (surface.status !== "awaiting-approval" && surface.gateOpenedAt.state === "present") {
    context.addIssue({
      code: "custom",
      path: ["gateOpenedAt"],
      message: `a ${surface.status} run is not waiting on a gate and cannot carry a gate instant`,
    });
  }
}

function refineActions(
  surface: {
    actions: readonly { key: string; kind: string; expectedVersion?: number }[];
    rowRevision: number;
  },
  context: z.RefinementCtx,
): void {
  const keys = surface.actions.map(({ key }) => key);
  if (new Set(keys).size !== keys.length) {
    context.addIssue({ code: "custom", path: ["actions"], message: "queue row action keys must be unique" });
  }
  for (const [index, action] of surface.actions.entries()) {
    if (action.kind !== "command") continue;
    if (action.expectedVersion !== surface.rowRevision) {
      context.addIssue({
        code: "custom",
        path: ["actions", index, "expectedVersion"],
        message: `action "${action.key}" targets version ${String(action.expectedVersion)}, but this row is `
          + `at revision ${String(surface.rowRevision)}; a served control's CAS target is the row it rides`,
      });
    }
  }
}

function refineLinkedRuns(
  surface: { runId: string; linkedRuns: readonly { runId: string }[] },
  context: z.RefinementCtx,
): void {
  const linkedIds = surface.linkedRuns.map(({ runId }) => runId);
  if (new Set(linkedIds).size !== linkedIds.length) {
    context.addIssue({ code: "custom", path: ["linkedRuns"], message: "linked run ids must be unique" });
  }
  if (linkedIds.includes(surface.runId)) {
    context.addIssue({ code: "custom", path: ["linkedRuns"], message: "a run cannot be linked to itself" });
  }
}

const baseFields = { ...QueueBaseFields, session: QueueSessionWireSchema };
const regular = z.strictObject({
  ...baseFields,
  surfaceKind: RowShapeSchema.extract(["single", "preview"]),
}).superRefine((surface, context) => {
  refineEndedAt(surface, context);
  refineGateOpenedAt(surface, context);
  refineActions(surface, context);
  refineLinkedRuns(surface, context);
});
const operation = z.strictObject({
  ...baseFields,
  surfaceKind: z.literal("operation"),
  memberRunIds: z.array(RunIdSchema),
  recordMembers: QueueRecordMembersSchema.optional(),
  memberRollup: z.strictObject({
    total: z.number().int().nonnegative(),
    terminal: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  memberPreview: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
}).superRefine((surface, context) => {
  refineEndedAt(surface, context);
  refineGateOpenedAt(surface, context);
  refineActions(surface, context);
  refineLinkedRuns(surface, context);
  if (new Set(surface.memberRunIds).size !== surface.memberRunIds.length) {
    context.addIssue({ code: "custom", path: ["memberRunIds"], message: "operation member ids must be unique" });
  }
  if (surface.memberRollup.total !== surface.memberRunIds.length) {
    context.addIssue({ code: "custom", path: ["memberRollup", "total"], message: "operation rollup total must match member ids" });
  }
  if (surface.memberRollup.terminal > surface.memberRollup.total || surface.memberRollup.failed > surface.memberRollup.terminal) {
    context.addIssue({ code: "custom", path: ["memberRollup"], message: "operation rollup counts are inconsistent" });
  }
});
export const QueueSurfaceWireSchema = z.union([regular, operation]);

export const DayCountWireSchema = z.strictObject({ day: LocalDateSchema, count: z.number().int().nonnegative() });
export const StatusCountWireSchema = z.strictObject({ status: QueueStatusSchema, count: z.number().int().nonnegative() });
export const WorkflowCountWireSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  count: z.number().int().nonnegative(),
  statusCounts: z.array(StatusCountWireSchema),
}).superRefine((entry, context) => {
  const statuses = entry.statusCounts.map(({ status }) => status);
  if (new Set(statuses).size !== statuses.length) {
    context.addIssue({ code: "custom", path: ["statusCounts"], message: "workflow statusCounts identities must be unique" });
  }
  const summed = entry.statusCounts.reduce((sum, { count }) => sum + count, 0);
  if (summed !== entry.count) {
    context.addIssue({
      code: "custom",
      path: ["statusCounts"],
      message: `workflow statusCounts must sum to count (${summed} !== ${entry.count})`,
    });
  }
});
export const WorkerMemberBasisSchema = z.strictObject({ lifetimeId: z.uuid().nullable(), version: z.number().int().nonnegative() });
export type WorkerMemberBasis = z.infer<typeof WorkerMemberBasisSchema>;

export const WorkerControlWireSchema = z.strictObject({
  basis: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("present"), value: WorkerMemberBasisSchema }), z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) })]),
});

export const WorkerLastRunWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), runId: RunIdSchema, traceId: TraceIdSchema,
    outcome: RunOutcomeSchema.optional(), endedAt: IsoInstantSchema.optional(),
    step: z.strictObject({ nodeId: NodeIdSchema, taskId: TaskIdSchema.optional(), state: z.enum(["open", "failed", "done"]), startedAt: IsoInstantSchema }).optional() }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["no-run-recorded", "run-unavailable"]) }),
]);

export const WorkerCardUnavailableReasonSchema = z.enum(["worker-member-authority-unavailable", "worker-current-owner-unavailable",
  "worker-browser-closure-or-health-unavailable", "worker-current-run-authority-unavailable", "worker-lifetime-unavailable",
  "worker-current-phase-unavailable", "worker-card-unavailable"]);

export const UnavailableWorkerCardWireSchema = z.strictObject({
  member: WorkerPoolMemberSchema,
  workerId: WorkerIdSchema,
  availability: z.strictObject({ state: z.literal("unavailable"), reason: WorkerCardUnavailableReasonSchema }),
}).refine(card => card.member.workerId === card.workerId, { path: ["member"], message: "worker card must bind its exact member" });

export const WorkerCardWireSchema = z.strictObject({
  member: WorkerPoolMemberSchema,
  workerId: WorkerIdSchema,
  sample: z.literal(true).optional(),
  workflowId: WorkflowIdSchema,
  state: WorkerStandingPhaseSchema,
  controls: WorkerControlWireSchema.optional(),
  directive: z.enum([...WorkerDirectiveSchema.options, "stop"]),
  startedAt: IsoInstantSchema,
  endedAt: IsoInstantSchema.optional(),
  stopReason: z.enum(["operator", "shutdown", "crashed", "not-started", "setup-refused"]).optional(),
  failureCode: ErrorCatalogCodeSchema.optional(),
  currentRun: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    z.strictObject({ state: z.literal("present"), runId: RunIdSchema, traceId: TraceIdSchema }),
  ]),
  browserRequirements: WorkerBrowserRequirementsWireSchema.optional(),
  closedBrowserSystems: z.array(BrowserSystemIdSchema).optional(),
  browsers: z.array(WorkerBrowserWireSchema),
  lastBrowsers: z.array(WorkerBrowserWireSchema).optional(),
  waitingActivity: WorkerWaitActivitySchema.optional(),
  refusal: z.strictObject({
    code: PreflightRefusalCodeSchema,
    summary: z.string().min(1).max(4096),
    retryAt: IsoInstantSchema,
  }).optional(),
  interrupt: StepInterruptWireSchema.optional(),
  lastRun: WorkerLastRunWireSchema.optional(),
  timeline: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present") }),
    z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["run-not-in-day", "timeline-incompatible", "no-steps-recorded", "run-unavailable"]) }),
  ]).optional(),
  availability: z.strictObject({ state: z.literal("available") }).optional(),
  revision: RowRevisionSchema,
}).superRefine((card, context) => {
  if (card.lastRun?.state === "present" && (card.lastRun.outcome === undefined) !== (card.lastRun.endedAt === undefined)) {
    context.addIssue({ code: "custom", path: ["lastRun"], message: "a last run carries outcome and endedAt together" });
  }
  if (card.lastBrowsers !== undefined && card.state !== "failed") {
    context.addIssue({ code: "custom", path: ["lastBrowsers"], message: "only a failed worker card carries last browsers" });
  }
  if (card.waitingActivity !== undefined && card.state !== "waiting") {
    context.addIssue({ code: "custom", path: ["waitingActivity"], message: "only a waiting worker card carries waitingActivity" });
  }
  if (card.refusal !== undefined && card.state !== "idle") {
    context.addIssue({ code: "custom", path: ["refusal"], message: "only an idle worker card carries a refusal" });
  }
  const terminal = card.state === "failed";
  const exited = terminal && card.stopReason !== "not-started";
  if (exited !== (card.endedAt !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["endedAt"],
      message: `a ${card.stopReason ?? card.state} worker card must ${exited ? "carry" : "carry no"} endedAt`,
    });
  }
  if (terminal !== (card.stopReason !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["stopReason"],
      message: `a ${card.state} worker card must ${terminal ? "carry" : "carry no"} stopReason`,
    });
  }
  if (card.stopReason === "setup-refused" && !WorkerSetupRefusalCodeSchema.safeParse(card.failureCode).success) {
    context.addIssue({ code: "custom", path: ["failureCode"], message: "a setup refusal must carry its setup failure code" });
  }
  if (card.endedAt !== undefined && Date.parse(card.endedAt) < Date.parse(card.startedAt)) {
    context.addIssue({ code: "custom", path: ["endedAt"], message: "worker endedAt precedes startedAt" });
  }
  if (card.member.workerId !== card.workerId || card.member.workflowId !== card.workflowId) {
    context.addIssue({ code: "custom", path: ["member"], message: "worker card must bind its exact member" });
  }
  if (terminal && card.browsers.length > 0) {
    context.addIssue({
      code: "custom",
      path: ["browsers"],
      message: `a ${card.state} worker card holds no browser sessions`,
    });
  }
  requireUnique(card.browsers.map(({ sessionId }) => String(sessionId)), "browsers", context);
});

export const WorkerPoolWireSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  desiredWorkers: z.number().int().nonnegative(),
  version: PositiveIntSchema,
  plannedBy: ActorIdSchema,
  plannedAt: IsoInstantSchema,
});
export type WorkerPoolWire = z.infer<typeof WorkerPoolWireSchema>;

function requireUnique(values: readonly string[], path: string, context: z.RefinementCtx): void {
  if (new Set(values).size !== values.length) {
    context.addIssue({ code: "custom", path: [path], message: `${path} identities must be unique` });
  }
}

export const DashboardDayWireSchema = z.strictObject({
  day: LocalDateSchema,
  descriptorHash: FingerprintSchema,
  projectionGeneration: ProjectionGenerationSchema,
  snapshotCursor: ProjectionCursorSchema,
  monthCounts: z.array(DayCountWireSchema),
  workflowCounts: z.array(WorkflowCountWireSchema),
  statusCounts: z.array(StatusCountWireSchema),
  queueSurfaces: z.array(QueueSurfaceWireSchema),
  attemptHistory: z.array(z.strictObject({ runId: QueueBaseFields.runId, startedAt: QueueBaseFields.startedAt, endedAt: QueueBaseFields.endedAt })).optional(),
  workerCards: z.array(WorkerCardWireSchema),
  unavailableWorkerCards: z.array(UnavailableWorkerCardWireSchema).optional(),
  workerAuthority: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), members: z.array(WorkerSlotRecordSchema) }),
    z.strictObject({ state: z.literal("unavailable"), members: z.array(WorkerSlotRecordSchema), reason: z.string().min(1) }),
  ]),
  workerPools: z.array(WorkerPoolWireSchema),
}).superRefine((day, context) => {
  requireUnique(day.monthCounts.map(({ day: value }) => value), "monthCounts", context);
  requireUnique(day.workflowCounts.map(({ workflowId }) => workflowId), "workflowCounts", context);
  requireUnique(day.statusCounts.map(({ status }) => status), "statusCounts", context);
  requireUnique(day.queueSurfaces.map(({ runId }) => runId), "queueSurfaces", context);
  requireUnique((day.attemptHistory ?? []).map(entry => entry.runId), "attemptHistory", context);
  if (day.attemptHistory !== undefined) {
    const rows = new Map(day.queueSurfaces.map(row => [row.runId, row]));
    if (day.attemptHistory.length !== day.queueSurfaces.length) {
      context.addIssue({ code: "custom", path: ["attemptHistory"], message: "attempt metadata must include every served run" });
    }
    for (const [index, entry] of day.attemptHistory.entries()) {
      const row = rows.get(entry.runId);
      if (row === undefined || row.startedAt !== entry.startedAt || JSON.stringify(row.endedAt) !== JSON.stringify(entry.endedAt)) {
        context.addIssue({ code: "custom", path: ["attemptHistory", index], message: "attempt metadata must match its exact served run" });
      }
    }
  }
  const cards = [...day.workerCards, ...day.unavailableWorkerCards ?? []];
  requireUnique(cards.map(({ workerId }) => workerId), "workerCards", context);
  requireUnique(day.workerAuthority.members.map(({ workerId }) => workerId), "workerAuthority", context);
  const memberCards = cards.filter(card => !("sample" in card) || card.sample !== true);
  if (day.workerAuthority.state === "present" && (day.workerAuthority.members.length !== memberCards.length
    || day.workerAuthority.members.some(member => member.retiredAt !== null || !memberCards.some(card =>
      card.workerId === member.workerId
      && card.member.ordinal === member.ordinal && card.member.poolIndex === member.poolIndex && card.member.workflowId === member.workflow)))) {
    context.addIssue({ code: "custom", path: ["workerAuthority"], message: "available worker authority requires every exact standing member card" });
  }
  requireUnique(day.workerPools.map(({ workflowId }) => workflowId), "workerPools", context);
});

export type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;
export type DashboardDayWire = z.infer<typeof DashboardDayWireSchema>;
