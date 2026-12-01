import { QueueParentSchema } from "./queue-parent.js";
import { DelegatedRecordRefSchema } from "../workflow/delegated-record.js";
import { RunOutcomeSchema, RunPauseSchema } from "../run/record.js";
import { ErrorCatalogCodeSchema, shortFailureText } from "../failures/error-catalog.js";
import { PreflightRefusalCodeSchema } from "../preflight/preflight-contract.js";
import { z } from "zod";
import { WorkerPoolMemberSchema, WorkerSlotRecordSchema } from "../run/worker-slot.js";
import { WorkerSetupRefusalCodeSchema } from "../run/worker-control.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { NotificationRecordSchema, NotificationTriggerSchema } from "../notifications/notifications.js";
import { NotificationTriggerEventSchema, StorageHealthConcernSchema, projectNotificationTrigger } from "../../rules/notifications/notification-triggers.js";
/** The two worker vocabularies are IMPORTED, not mirrored; the queue's priority enum is a copy only because the envelope module reaches a checkpoint module. */
import { ActionDescriptorWireSchema } from "./actions.js";
import { RunSessionOriginSchema } from "../run/session.js";
import {
  ActorIdSchema,
  BrowserSessionIdSchema,
  BrowserSystemIdSchema,
  FailureIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ItemIdSchema,
  NodeIdSchema,
  TaskIdSchema,
  LocalDateSchema,
  NotificationIdSchema,
  CommandIdSchema,
  PositiveIntSchema,
  ProjectionCursorSchema,
  RunIdSchema,
  TraceIdSchema,
  WorkerIdSchema,
  WorkflowIdSchema,
  RunSessionIdSchema,
} from "../../rules/identity/ids.js";
import {
  PanelKindSchema,
  ProjectionGenerationSchema,
  RowRevisionSchema,
  RunAppVersionSchema,
  RunDetailSectionSchema,
} from "./primitives.js";

export const ResolvedInstanceSchema = z.strictObject({
  system: BrowserSystemIdSchema,
  instance: z.enum(["prod", "test"]),
});

export const QueueStatusSchema = z.enum([
  "queued", "running", "cancelling", "blocked", "awaiting-approval", "done", "failed", "cancelled", "partial",
]);

const PipelineStepWireSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string().min(1),
    /* The SAME vocabulary the run-detail timeline step carries, less its `replayed` arm (a replayed node emits no span, so no chip measures it). */
  state: z.enum(["pending", "active", "done", "failed", "skipped", "blocked", "cancelled"]),
    /* Sum before rounding; unmeasured categories have no duration, never zero. */
  durationSec: z.number().int().nonnegative().optional(),
    /* The largest execution count of a member node, present only at two or more; absence means no member reran. */
  executions: z.number().int().min(2).optional(),
});

/** The run's own so-what, as the queue's chip band prints it, with the values the RECEIPT prints — not a second derivation over the terminal result. */
const RunFactWireSchema = z.strictObject({
  label: z.string().min(1),
  value: z.string().min(1),
});

/** A run this row DELEGATED TO and is waiting on; the chip needs where to jump, what to call it, and what it is doing, so the wire carries all three. */
const LinkedRunWireSchema = z.strictObject({
  runId: RunIdSchema,
  partitionDay: LocalDateSchema,
  workflowId: WorkflowIdSchema,
  label: z.string().min(1),
  panelKind: PanelKindSchema,
  status: QueueStatusSchema,
});

export const QueueParentWireSchema = QueueParentSchema.extend({ ...LinkedRunWireSchema.shape, title: z.string().min(1) });

export const QueueMemberTargetSchema = z.discriminatedUnion("section", [
  LinkedRunWireSchema.extend({ section: z.literal("logs") }),
  LinkedRunWireSchema.extend({ section: z.literal("review"), record: DelegatedRecordRefSchema }),
]);
const MemberPresentationFields = {
  title: z.string().min(1), status: QueueStatusSchema,
  statusLabel: z.enum(["Done", "Running", "Reading", "Looking up", "Verified", "Needs lookup", "Needs review", "Ready", "Saved", "Saving", "Previewing", "Previewed", "Not approved", "Failed", "Blocked", "Cancelled", "Skipped", "Done outside Relay"]),
  childRunIds: z.array(RunIdSchema), target: QueueMemberTargetSchema,
};
export const QueueRecordMemberSchema = z.strictObject({
  kind: z.literal("record"), record: DelegatedRecordRefSchema, ...MemberPresentationFields,
}).superRefine((member, context) => {
  if (new Set(member.childRunIds).size !== member.childRunIds.length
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

/** The run's scheduling class, read from the run envelope (its one home); a deliberate MIRROR kept member-for-member identical by the mirror joint. */
export const QueuePrioritySchema = z.enum(["interactive", "bulk"]);

const QueueSessionWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), sessionId: RunSessionIdSchema,
    itemScope: z.enum(["workflow", "session"]),
    // Absent only in frozen pre-batch queue snapshots.
    presentation: z.strictObject({ layout: z.enum(["items", "batch"]), groupInQueue: z.boolean(), version: PositiveIntSchema, startedAt: IsoInstantSchema }).optional(),
    origin: RunSessionOriginSchema.optional(),
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);

/** The `△ N` chip's REAL count; the three visible channels — icon, hue and this count — are what separate two statuses that draw the same word. */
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
  tone: z.enum(["success", "warning", "neutral"]),
});
export type QueueBusinessOutcome = z.infer<typeof QueueBusinessOutcomeSchema>;

/** A pending Pause or Stop on claimed work: the current step is cancelled, or its fenced save finishes first. */
export const StepInterruptWireSchema = z.strictObject({
  action: z.enum(["pause", "stop"]),
  step: z.enum(["cancel", "finish-write"]),
});
export type StepInterruptWire = z.infer<typeof StepInterruptWireSchema>;

/** Served when a queued run's workflow has no live worker. The sentence is fixed and value-free. */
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
/** Served in place of a workflow ID this build lacks; actions and de-duplication key on run ID, never on it. */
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
    /* Present when an assistant command started this run; readOnly is a dry run or a workflow with no transaction node. */
  startedBy: z.strictObject({ kind: z.literal("assistant"), readOnly: z.boolean() }).optional(),
    /* The app build THIS RUN was enqueued under — not the build serving the page; a run enqueued before the stamp existed says so, with its reason. */
  appVersion: RunAppVersionSchema,
  descriptorVersion: PositiveIntSchema,
  descriptorHash: FingerprintSchema,
  configFingerprint: FingerprintSchema,
  resolvedInstances: z.array(ResolvedInstanceSchema),
    /* Whether this run is a REHEARSAL, read from the one envelope home of the flag; there is no absent arm and there must never be one. */
  dryRun: z.boolean(),
  pause: RunPauseSchema.optional(),
  pauseControl: z.strictObject({ state: z.enum(["running", "pause-pending", "paused", "unavailable"]),
    expectedVersion: PositiveIntSchema, command: z.enum(["pause", "resume"]).optional() }).optional(),
  interrupt: StepInterruptWireSchema.optional(),
    /* The scheduling class, read from the run envelope (its one home) exactly as `dryRun` is; there is no absent arm and there must never be one. */
  priority: QueuePrioritySchema,
    /* This run's ORDINAL within its workflow — the footer's `#N`; durable and assigned at enqueue, never derived from a row's position in a day's page. */
  runNumber: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: PositiveIntSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
    /* The runs this row DELEGATED TO and is waiting on; an EMPTY array is a real answer — this run spawned no child that keeps its own row. */
  linkedRuns: z.array(LinkedRunWireSchema),
    /* What this run PRODUCED, in the words its receipt uses; read from the run's ALREADY-DERIVED evidence receipt, and never an act that persists a row. */
  facts: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.array(RunFactWireSchema).min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  startedAt: IsoInstantSchema,
  updatedAt: IsoInstantSchema,
    /* The run's terminal instant, served explicitly: `updatedAt` happens to equal it on a settled run, but a row that computed a duration from it would rely on an invariant it cannot see. */
  endedAt: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
    /* When the OPEN gate opened — the row's `Waiting on you · 10m`; present ONLY on a waiting row, because an age is only computable from an instant the server dates the gate with. */
  gateOpenedAt: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
    /* What this run is ABOUT, in the system's own words: the title `presentation.title` composed from the start input, REPLACED once the run's own reads settle the subject's name. */
  title: z.string().min(1),
    /* The operator's own name for this run, when they have given it one; authority-owned and written only by the `rename` command, served in its own right rather than collapsed into `title`. */
  displayName: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  subtitle: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  status: QueueStatusSchema,
    /* Set on a queued row whose workflow has no live worker; absent while one is alive. */
  notStarting: QueueNotStartingWireSchema.optional(),
  operatorWait: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), kind: z.literal("duo"), system: BrowserSystemIdSchema, since: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent") }),
  ]),
    /* Who cancelled a cancelled run: the operator, or Relay when the profile logged out or the queue went stale. */
  cancelledBy: z.enum(["operator", "logout", "stale-queue"]).optional(),
  outcome: QueueBusinessOutcomeSchema.optional(),
  liveMessage: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  warnings: RunWarningsWireSchema,
  pipeline: z.array(PipelineStepWireSchema),
  panelKind: PanelKindSchema,
  availableSections: z.array(RunDetailSectionSchema),
    /* The row's OWN command controls, satisfying the rule that interactive run controls require an `ActionDescriptorWire` and status-key-to-command branches fail. */
  actions: z.array(ActionDescriptorWireSchema),
  rowRevision: RowRevisionSchema,
} as const;

/** The statuses whose run has stopped for good — the ones that HAVE a duration. */
export const TERMINAL_QUEUE_STATUSES: ReadonlySet<z.infer<typeof QueueStatusSchema>> =
  new Set(["done", "failed", "cancelled", "partial"]);

/** The same fact as a predicate, for surfaces that hold a plain status string. */
export function isTerminalQueueStatus(status: string): boolean {
  return TERMINAL_QUEUE_STATUSES.has(QueueStatusSchema.parse(status));
}

/** An in-flight row may never claim a terminal instant: the row that says when a run ended is the row that says it is over. */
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

/** Only a row that IS waiting may date a gate; the same shape as the ended-at refinement, so a status that names no wait can never draw an age. */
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

/** A served control must name THIS row's revision, and must name itself once; the CAS half is load-bearing because every action surface sends it as the command's target version. */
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
  surfaceKind: z.enum(["single", "preview"]),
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
    /* The first few members BY NAME, so a counted anchor whose own title is a number still says who is in it; on the OPERATION variant alone and DERIVED from the member rows' own served titles. */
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
/** One workflow's day, counted ONCE and served with its status dimension, because two questions of the shell ask of the same counted day. */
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
/** Current session identity plus dated resource-owner observation. Historical spans
 * without an observation remain explicitly unverified; URLs and private profile paths are not served. */
export const WorkerBrowserWireSchema = z.strictObject({
  sessionId: BrowserSessionIdSchema,
  system: BrowserSystemIdSchema,
  openedAt: IsoInstantSchema,
  observation: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), health: z.enum(["starting", "authenticated", "unknown", "failed"]), observedAt: IsoInstantSchema,
      instance: z.string().optional(), browserMode: z.enum(["headed", "headless"]), configFingerprint: FingerprintSchema }),
    z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) }),
  ]).optional(),
  /** needs-duo: this worker holds the live Duo lease for the system; signed-out is never served without recorded authentication history. */
  signIn: z.enum(["signed-in", "signing-in", "needs-duo", "signed-out", "unknown"]).optional(),
});

/** The browser systems a worker for this workflow may need, independently of whether any session is open yet; this block is descriptor authority, and optional is read-forward compatibility only. */
export const WorkerBrowserRequirementsWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    systems: z.array(BrowserSystemIdSchema).superRefine((systems, context) => {
      if (new Set(systems).size !== systems.length) {
        context.addIssue({ code: "custom", message: "worker browser requirement systems must be unique" });
      }
    }),
    /** Required systems with no open, authenticated session. */
    missing: z.array(BrowserSystemIdSchema).optional(),
  }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) }),
]);

/** The member fence a worker command cites: the pool member's lifetime in this boot (null before its first spawn) and its version. */
export const WorkerMemberBasisSchema = z.strictObject({ lifetimeId: z.uuid().nullable(), version: z.number().int().nonnegative() });
export type WorkerMemberBasis = z.infer<typeof WorkerMemberBasisSchema>;

/** ONE worker, AS THE POOL HOLDS IT: the in-memory member joined with its durable slot and the browser sessions it reports. */
export const WorkerControlWireSchema = z.strictObject({
  basis: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("present"), value: WorkerMemberBasisSchema }), z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) })]),
});

/** The run this worker last claimed, read durably so it survives a restart; outcome and endedAt are the run's own terminal facts. */
export const WorkerLastRunWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), runId: RunIdSchema, traceId: TraceIdSchema,
    outcome: RunOutcomeSchema.optional(), endedAt: IsoInstantSchema.optional(),
    /** The worker's last task span on its claimed attempt; an open span is the step a crashed worker died in. */
    step: z.strictObject({ nodeId: NodeIdSchema, taskId: TaskIdSchema.optional(), state: z.enum(["open", "failed", "done"]), startedAt: IsoInstantSchema }).optional() }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["no-run-recorded", "run-unavailable"]) }),
]);

export const WorkerCardUnavailableReasonSchema = z.enum(["worker-member-authority-unavailable", "worker-current-owner-unavailable",
  "worker-browser-closure-or-health-unavailable", "worker-current-run-authority-unavailable", "worker-lifetime-unavailable",
  "worker-current-phase-unavailable", "worker-card-unavailable"]);

/** A standing member whose card could not be built; its siblings still serve full cards. */
export const UnavailableWorkerCardWireSchema = z.strictObject({
  member: WorkerPoolMemberSchema,
  workerId: WorkerIdSchema,
  availability: z.strictObject({ state: z.literal("unavailable"), reason: WorkerCardUnavailableReasonSchema }),
}).refine(card => card.member.workerId === card.workerId, { path: ["member"], message: "worker card must bind its exact member" });

export const WorkerCardWireSchema = z.strictObject({
  member: WorkerPoolMemberSchema,
  workerId: WorkerIdSchema,
  /** A copy profile's sample card: drawn on Sessions, never a pool member. */
  sample: z.literal(true).optional(),
  /** The one workflow this worker claims for (ref execution-and-sessions ) — from its slot, never guessed. */
  workflowId: WorkflowIdSchema,
  state: z.enum(["running", "starting", "idle", "waiting", "paused", "failed"]),
  controls: WorkerControlWireSchema.optional(),
  /** What the operator last ASKED of this worker; `run` is the un-directed state. */
  directive: z.enum(["run", "pause", "stop"]),
  /** The spawn instant; for a member that never started, when its slot was planned. */
  startedAt: IsoInstantSchema,
  /** Present iff the member exited — the observed exit instant, never `now`. */
  endedAt: IsoInstantSchema.optional(),
  /** Present iff the card is failed. */
  stopReason: z.enum(["operator", "shutdown", "crashed", "not-started", "setup-refused"]).optional(),
  /** The catalog code a worker reported before it exited. */
  failureCode: ErrorCatalogCodeSchema.optional(),
  currentRun: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    z.strictObject({ state: z.literal("present"), runId: RunIdSchema, traceId: TraceIdSchema }),
  ]),
  browserRequirements: WorkerBrowserRequirementsWireSchema.optional(),
  closedBrowserSystems: z.array(BrowserSystemIdSchema).optional(),
  browsers: z.array(WorkerBrowserWireSchema),
  /** Failed cards only: the exited member's sessions as last observed. */
  lastBrowsers: z.array(WorkerBrowserWireSchema).optional(),
  waitingActivity: z.enum(["acquiring", "authenticating", "closing"]).optional(),
  /** Present while this idle worker waits out a preflight refusal. */
  refusal: z.strictObject({
    code: PreflightRefusalCodeSchema,
    summary: z.string().min(1).max(4096),
    retryAt: IsoInstantSchema,
  }).optional(),
  interrupt: StepInterruptWireSchema.optional(),
  lastRun: WorkerLastRunWireSchema.optional(),
  /** Whether the current or last run's steps can be shown; the steps themselves stay on its queue row. */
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
  // An exited member holds no live process or browser resource.
  if (terminal && card.browsers.length > 0) {
    context.addIssue({
      code: "custom",
      path: ["browsers"],
      message: `a ${card.state} worker card holds no browser sessions`,
    });
  }
  requireUnique(card.browsers.map(({ sessionId }) => String(sessionId)), "browsers", context);
});
/** Durable notification row → wire: severity orders by what the operator must DO, and `snoozed` wins the state only while the snooze is still in force. */
export function notificationWireOf(
  record: z.infer<typeof NotificationRecordSchema>,
  nowMs: number,
  context?: NotificationDisplayContext,
  sourceEvent?: z.infer<typeof NotificationSourceEventWireSchema>,
  readOnlyHistory?: true,
  standing?: true,
): z.infer<typeof NotificationWireSchema> {
  const history = readOnlyHistory === true ? { readOnlyHistory } : {};
  if (record.trigger === "backfill-gap") {
    return NotificationWireSchema.parse({
      ...history,
      kind: "backfill-gap",
      notificationId: record.notificationId,
      actorId: record.actorId,
      channel: record.channel,
      count: record.count,
      publicationId: sha256Hex(`notification-publication:${record.notificationId}:${String(record.count)}:${record.lastSeenAt}`),
      severity: "error",
      title: notificationTitle(record.trigger),
      state: "pinned",
      occurredAt: record.lastSeenAt,
      sourceEvent: sourceEvent ?? { state: "unavailable" },
    });
  }
  const readState = readOnlyHistory === true ? "read" : record.status;
  const snoozed = readOnlyHistory !== true && record.snooze.state === "snoozed" && Date.parse(record.snooze.until) > nowMs;
  if (record.trigger === "command") {
    const link = record.links[0];
    if (link?.kind !== "recovery" && link?.kind !== "command-result" && link?.kind !== "bulk-result") {
      throw new Error("command notice requires a command link");
    }
    return NotificationWireSchema.parse({
      ...history,
      kind: "command",
      notificationId: record.notificationId,
      actorId: record.actorId,
      channel: "ping",
      count: record.count,
      publicationId: sha256Hex(`notification-publication:${record.notificationId}:${String(record.count)}:${record.lastSeenAt}`),
      severity: link.kind === "recovery" ? "error" : "warning",
      title: record.title,
      summary: record.summary,
      readState,
      state: snoozed ? "snoozed" : readState,
      ...(snoozed && record.snooze.state === "snoozed" ? { snoozedUntil: record.snooze.until } : {}),
      occurredAt: record.lastSeenAt,
      revision: record.version,
      context: context ?? { state: "unavailable" },
      sourceEvent: sourceEvent ?? { state: "unavailable" },
      priority: readState === "unread" && !snoozed,
      link,
      ...(standing === true && readOnlyHistory !== true ? { standing } : {}),
    });
  }
  const severity = record.trigger === "failed" || record.trigger === "write-parked"
    ? "error"
    : record.trigger === "verified-done"
      ? "info"
      : "warning";
  const link = record.links[0];
  return NotificationWireSchema.parse({
    ...history,
    kind: "notification",
    notificationId: record.notificationId,
    actorId: record.actorId,
    severity,
    title: notificationTitle(record.trigger),
    summary: record.trigger === "failed" ? shortFailureText(record.summary) : record.summary,
    channel: record.channel,
    count: record.count,
    trigger: record.trigger,
    readState,
    publicationId: sha256Hex(`notification-publication:${record.notificationId}:${String(record.count)}:${record.lastSeenAt}`),
    state: snoozed ? "snoozed" : readState,
    ...(snoozed && record.snooze.state === "snoozed" ? { snoozedUntil: record.snooze.until } : {}),
    occurredAt: record.lastSeenAt,
    revision: record.version,
    context: context ?? { state: "unavailable" },
    sourceEvent: sourceEvent ?? { state: "unavailable" },
    ...(link === undefined ? {} : { link: link.kind === "storage" ? { kind: "storage" } : link }),
    ...(standing === true && readOnlyHistory !== true ? { standing } : {}),
  });
}

/** Compose public text from closed trigger codes, never private diagnostic prose. */
export function notificationTitle(trigger: z.infer<typeof NotificationTriggerSchema>): string {
  const titles: Record<typeof trigger, string> = { failed: "Run failed", "gate-waiting": "Run waiting", "write-parked": "Write parked", repeating: "Repeating failure", storage: "Storage needs attention", "verified-done": "Verified completion", "backfill-gap": "Notification history is incomplete", command: "Command needs attention" };
  return titles[trigger];
}
const NotificationLinkWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run"), runId: RunIdSchema }),
  z.strictObject({ kind: z.literal("failure"), runId: RunIdSchema, failureId: FailureIdSchema }),
  z.strictObject({ kind: z.literal("storage") }),
]);

export const NotificationDisplayContextSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("storage"), concern: StorageHealthConcernSchema }),
  z.strictObject({ state: z.literal("available"), workflow: z.string().min(1), subject: z.string().min(1) }),
  z.strictObject({ state: z.literal("workflow-only"), workflow: z.string().min(1) }),
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("not-applicable") }),
]);
export type NotificationDisplayContext = z.infer<typeof NotificationDisplayContextSchema>;

export const NotificationSourceEventWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("available"), kind: z.enum(NotificationTriggerEventSchema.options.map(option => option.shape.kind.value) as [string, ...string[]]) }),
  z.strictObject({ state: z.literal("unavailable") }),
]);

export function notificationSourceEventOf(record: z.infer<typeof NotificationRecordSchema>, source?: {
  actorId: string; notificationId: string; adopted: boolean; event: unknown;
}): z.infer<typeof NotificationSourceEventWireSchema> {
  if (source === undefined) return { state: "unavailable" };
  if (source.adopted || source.actorId !== record.actorId || source.notificationId !== record.notificationId) throw new Error("NOTIFICATION_PUBLICATION_OWNER_MISMATCH");
  const event = NotificationTriggerEventSchema.parse(source.event);
  const projection = projectNotificationTrigger(event);
  if (projection.trigger !== record.trigger || projection.dedupeFingerprint !== record.dedupeFingerprint) throw new Error("NOTIFICATION_PUBLICATION_ROW_MISMATCH");
  return { state: "available", kind: event.kind };
}

const StorageNotificationGroupSchema = z.strictObject({
  concern: StorageHealthConcernSchema,
  members: z.array(z.strictObject({ notificationId: NotificationIdSchema, revision: RowRevisionSchema })).min(2),
});

const StandardNotificationWireSchema = z.strictObject({
  group: StorageNotificationGroupSchema.optional(),
  kind: z.literal("notification"),
  readOnlyHistory: z.literal(true).optional(),
  channel: z.enum(["ping", "inbox"]),
  count: PositiveIntSchema,
  publicationId: FingerprintSchema,
  trigger: NotificationTriggerSchema.exclude(["backfill-gap", "command"]),
  readState: z.enum(["read", "unread"]),
  notificationId: NotificationIdSchema,
  actorId: ActorIdSchema,
  severity: z.enum(["info", "warning", "error"]),
  title: z.string().min(1),
  summary: z.string().min(1).max(1_000).optional(),
  state: z.enum(["unread", "read", "snoozed"]),
  snoozedUntil: IsoInstantSchema.optional(),
  occurredAt: IsoInstantSchema,
  revision: RowRevisionSchema,
  context: NotificationDisplayContextSchema,
  sourceEvent: NotificationSourceEventWireSchema.optional(),
  link: NotificationLinkWireSchema.optional(),
  /** Still waiting on the operator, so it cannot be cleared until handled. */
  standing: z.literal(true).optional(),
});

/** A stored command notice: Priority while unread and not snoozed; recovery is an error, a refused command or incomplete batch a warning. */
const CommandNotificationWireSchema = z.strictObject({
  kind: z.literal("command"),
  readOnlyHistory: z.literal(true).optional(),
  channel: z.literal("ping"),
  count: PositiveIntSchema,
  publicationId: FingerprintSchema,
  readState: z.enum(["read", "unread"]),
  notificationId: NotificationIdSchema,
  actorId: ActorIdSchema,
  severity: z.enum(["warning", "error"]),
  title: z.string().min(1),
  summary: z.string().min(1).max(1_000),
  state: z.enum(["unread", "read", "snoozed"]),
  snoozedUntil: IsoInstantSchema.optional(),
  occurredAt: IsoInstantSchema,
  revision: RowRevisionSchema,
  context: NotificationDisplayContextSchema,
  sourceEvent: NotificationSourceEventWireSchema.optional(),
  priority: z.boolean(),
  link: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("recovery"), commandId: CommandIdSchema }),
    z.strictObject({ kind: z.literal("command-result"), commandId: CommandIdSchema }),
    z.strictObject({ kind: z.literal("bulk-result"), bulkCommandId: CommandIdSchema }),
  ]),
  /** A recovery whose command is still unsettled, so it cannot be cleared yet. */
  standing: z.literal(true).optional(),
});

const BackfillGapNotificationWireSchema = z.strictObject({
  kind: z.literal("backfill-gap"),
  readOnlyHistory: z.literal(true).optional(),
  channel: z.literal("ping"),
  count: z.literal(1),
  publicationId: FingerprintSchema,
  notificationId: NotificationIdSchema,
  actorId: ActorIdSchema,
  severity: z.literal("error"),
  title: z.literal("Notification history is incomplete"),
  state: z.literal("pinned"),
  occurredAt: IsoInstantSchema,
  sourceEvent: NotificationSourceEventWireSchema.optional(),
});

export const NotificationWireSchema = z.discriminatedUnion("kind", [
  StandardNotificationWireSchema,
  CommandNotificationWireSchema,
  BackfillGapNotificationWireSchema,
]).superRefine((row, context) => {
  if (row.kind === "notification" && row.group !== undefined) {
    if (row.trigger !== "storage" || row.context.state !== "storage" || row.context.concern !== row.group.concern
      || row.sourceEvent?.state !== "available" || row.sourceEvent.kind !== "storage-degraded"
      || !row.group.members.some(member => member.notificationId === row.notificationId && member.revision === row.revision)) {
      context.addIssue({ code: "custom", path: ["group"], message: "storage group requires proven concern and exact representative membership" });
    }
    requireUnique(row.group.members.map(member => member.notificationId), "group.members", context);
  }
  if (row.kind !== "backfill-gap" && (row.state === "snoozed") !== (row.snoozedUntil !== undefined)) {
    context.addIssue({ code: "custom", path: ["snoozedUntil"], message: "snoozed state requires its server expiry hint" });
  }
});

/** Worker commands use only the worker_pools row version as their CAS basis. */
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
  /** One entry per workflow that HAS a pool row; see `WorkerPoolWireSchema`. */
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

export type NotificationWire = z.infer<typeof NotificationWireSchema>;

/** Each durable notification a listed row stands for, with its revision: a storage group stands for its members. */
function memberRevisions(row: NotificationWire): ReadonlyMap<string, number> {
  if (row.kind === "notification" && row.group !== undefined) return new Map(row.group.members.map(member => [member.notificationId, member.revision]));
  return new Map([[row.notificationId, row.kind === "backfill-gap" ? 0 : row.revision]]);
}

/** Whether a listed row is ahead of the held rows: newer for one of its notifications, or holding one they lack, and older for none. */
export function listedAhead(rows: readonly NotificationWire[], listed: NotificationWire, requireOverlap = false): boolean {
  const held = new Map(rows.flatMap(row => [...memberRevisions(row)]));
  const entries = [...memberRevisions(listed)];
  return (!requireOverlap || entries.some(([id]) => held.has(id)))
    && entries.some(([id, revision]) => (held.get(id) ?? -1) < revision)
    && entries.every(([id, revision]) => (held.get(id) ?? -1) <= revision);
}

/** Puts a listed row in place of every held row it stands for, when it is ahead of them; otherwise the held rows stand. */
export function upsertListedRow(rows: readonly NotificationWire[], listed: NotificationWire): readonly NotificationWire[] {
  const incoming = memberRevisions(listed);
  const covered = rows.filter(row => [...memberRevisions(row).keys()].some(id => incoming.has(id)));
  if (!listedAhead(covered, listed)) return rows;
  return [...rows.filter(row => !covered.includes(row)), listed];
}
