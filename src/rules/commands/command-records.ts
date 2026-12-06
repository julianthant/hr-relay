import { z } from "zod";
import { RunContinuationSchema } from "../../models/run/continuation.js";
import { FailureResolutionTargetSchema } from "../../models/trust/failure-resolution.js";
import { WriteIntentRecordSchema } from "../write-safety/write-safety.js";
import { ProtectedSettingsReceiptEntriesSchema } from "../../models/config/protected-settings.js";
import { ActorIdSchema, CommandAuditIdSchema, CommandIdSchema, DependencyIdSchema, FingerprintSchema, GateIdSchema, IntakeSessionIdSchema, IsoInstantSchema, NonNegativeIntSchema, NotificationIdSchema, PositiveIntSchema, RunIdSchema, RunSessionIdSchema, StartPlanIdSchema, WorkerIdSchema, WorkflowIdSchema } from "../identity/ids.js";
import { JsonValueSchema, canonicalJsonStringify } from "../validation/canonical-json.js";
import { RowRevisionSchema } from "../../models/dashboard/primitives.js";
import type { CommandResult, DashboardCommandRequest } from "./commands.js";
import { CommandRequestSchema } from "./families/request.js";
import { ParkedWriteCheckAcknowledgementSchema } from "./families/worker.js";

export const CommandTargetReferenceSchema = z.discriminatedUnion("family", [
  z.strictObject({ family: z.literal("ocr-review"), runId: RunIdSchema }),
  z.strictObject({ family: z.literal("application"), runtimeGeneration: PositiveIntSchema }),
  z.strictObject({ family: z.literal("assistant-model-preference"), profileId: z.uuid(), revision: PositiveIntSchema }),
  z.strictObject({family:z.literal("failure-resolution"), runId:RunIdSchema, failureId:FailureResolutionTargetSchema.shape.failureId}),
  z.strictObject({ family: z.literal("workflow-batch"), batchId: RunSessionIdSchema }),
  z.strictObject({
    family: z.literal("start"),
    workflowId: WorkflowIdSchema,
    startPlanId: StartPlanIdSchema,
    expectedVersion: PositiveIntSchema,
  }),
  z.strictObject({ family: z.literal("intake"), intakeSessionId: IntakeSessionIdSchema }),
  z.strictObject({ family: z.literal("worker-browser"), workerId: WorkerIdSchema }),
  /** The per-workflow pool row `plan-worker-count` advanced. */
  z.strictObject({ family: z.literal("worker-pool"), workflowId: WorkflowIdSchema }),
  z.strictObject({ family: z.literal("settings"), revision: PositiveIntSchema }),
  z.strictObject({ family: z.literal("protected-settings"), revision: PositiveIntSchema }),
  z.strictObject({ family: z.literal("run"), runId: RunIdSchema }),
  z.strictObject({ family: z.literal("gate"), runId: RunIdSchema, gateId: GateIdSchema }),
  z.strictObject({ family: z.literal("notification"), notificationId: NotificationIdSchema }),
]);

export const CommandRejectionCodeSchema = z.enum([
  "DATABASE_WRITER_UNAVAILABLE", "WORKER_PAUSE_SETTLING",
  "OCR_REVIEW_REFUSED",
  "RUN_CONTINUATION_REFUSED", "RUN_RESUME_AWAITS_RETRIED_MEMBERS",
  "SAMPLE_RUN_REFUSED",
  "RUN_START_PLAN_EXPIRED",
  "RUN_START_RESTART_REQUIRED",
  "RUN_START_READINESS_BLOCKED",
  "RUN_START_READINESS_UNAVAILABLE",
  "RUN_START_READINESS_CHANGED",
  "PREFLIGHT_EVIDENCE_EXPIRED",
  "PREFLIGHT_TIMEOUT",
  "invalid-state",
  "target-not-found",
  "target-deleted",
  "replan-required",
  "authority-unavailable",
  "policy-refused",
  "schema-mismatch",
  "patch-fingerprint-mismatch",
  "envelope-fingerprint-mismatch",
  "not-editable",
  "invalid-value",
  "cross-field-invalid",
  "document-too-large",
  "directory-integrity",
  "lock-unavailable",
  "command-divergent",
  "write-id-reused",
  "active-version-blockers",
    /* The arm is schema-recognized but its owning milestone has not activated it; this result is computed with ZERO authority side effects. */
  "capability-unavailable",
  "bulk-child-errored",
]);

export const RunWorkerStartupFailureSchema = z.strictObject({
  state: z.enum(["refused", "unknown"]), code: z.literal("RUN_QUEUED_WORKER_UNAVAILABLE"),
  message: z.string().min(1), detail: z.string().min(1), commandId: CommandIdSchema.optional(),
});
export type RunWorkerStartupFailure = z.infer<typeof RunWorkerStartupFailureSchema>;

export const NotificationCommandReceiptSchema = z.strictObject({
  actorId: ActorIdSchema,
  changes: z.array(z.strictObject({ notificationId: NotificationIdSchema, revision: RowRevisionSchema })),
  snoozedUntil: IsoInstantSchema.optional(),
});

const CommandLandingResultSchema = z.strictObject({
  state: z.enum(["applied", "already-applied"]),
  commandId: CommandIdSchema,
  affectedTargets: z.array(CommandTargetReferenceSchema),
  noChange: z.literal("no-matching-notifications").optional(),
  notificationReceipt: NotificationCommandReceiptSchema.optional(),
  restartRequired: z.boolean().optional(),
  settingsRevision: PositiveIntSchema.optional(),
  settingsFingerprint: FingerprintSchema.optional(),
  revision: PositiveIntSchema.optional(),
  entries: ProtectedSettingsReceiptEntriesSchema.optional(),
  workerStartup: RunWorkerStartupFailureSchema.optional(),
}).superRefine((result, context) => {
  if (result.workerStartup !== undefined && !result.affectedTargets.some(target => target.family === "run")) {
    context.addIssue({ code: "custom", path: ["workerStartup"], message: "worker startup requires the retained queued run targets" });
  }
  if ((result.affectedTargets.length === 0) !== (result.noChange !== undefined)) {
    context.addIssue({ code: "custom", path: ["affectedTargets"], message: "only an explicit no-matching-notifications result may have no affected targets" });
  }
  if (result.notificationReceipt !== undefined) {
    const ids = new Set(result.notificationReceipt.changes.map(change => change.notificationId));
    if (ids.size !== result.notificationReceipt.changes.length || ids.size !== result.affectedTargets.length
      || !result.affectedTargets.every(target => target.family === "notification" && ids.delete(target.notificationId))) {
      context.addIssue({ code: "custom", path: ["notificationReceipt"], message: "notification receipt must name every affected notification exactly once" });
    }
  }
  const settingsTargets = result.affectedTargets.filter((target) => target.family === "settings");
  const protectedTargets = result.affectedTargets.filter((target) => target.family === "protected-settings");
  const hasOrdinaryResult = result.restartRequired !== undefined
    || result.settingsRevision !== undefined
    || result.settingsFingerprint !== undefined;
  const hasProtectedResult = result.revision !== undefined
    || result.entries !== undefined;
  if (settingsTargets.length === 0 && protectedTargets.length === 0) {
    if (hasOrdinaryResult || hasProtectedResult) {
      context.addIssue({
        code: "custom",
        message: "settings result fields require one settings or protected-settings target",
      });
    }
    return;
  }
  if (settingsTargets.length === 1) {
    const target = settingsTargets[0];
    if (result.affectedTargets.length !== 1 || target === undefined
      || result.restartRequired === undefined
      || result.settingsRevision !== target.revision
      || result.settingsFingerprint === undefined

      || result.revision !== undefined
      || result.entries !== undefined) {
      context.addIssue({
        code: "custom",
        message: "an ordinary settings result requires an explicit restart decision and its exact revision/fingerprint only",
      });
    }
    return;
  }
  const target = protectedTargets[0];
  if (protectedTargets.length !== 1 || result.affectedTargets.length !== 1 || target === undefined) {
    context.addIssue({
      code: "custom",
      path: ["affectedTargets"],
      message: "a protected settings result must affect exactly one protected-settings revision",
    });
    return;
  }
  if (result.restartRequired !== false
    || result.revision !== target.revision
    || result.entries === undefined
    || result.settingsRevision !== undefined
    || result.settingsFingerprint !== undefined) {
    context.addIssue({
      code: "custom",
      message: "a protected settings result requires restartRequired=false and its exact revision/presence entries only",
    });
  }
});

export const CommandResultSchema = z.discriminatedUnion("state", [
  CommandLandingResultSchema,
  z.strictObject({ state: z.literal("pending"), commandId: CommandIdSchema }),
  z.strictObject({ state: z.literal("confirmation-required"), commandId: CommandIdSchema, warningDigest: FingerprintSchema, message: z.string().min(1) }),
  // Only unplanned pools report version zero; all other targets start at one.
  z.strictObject({ state: z.literal("conflict"), commandId: CommandIdSchema, currentVersion: NonNegativeIntSchema, message: z.string().min(1) }),
  z.strictObject({ state: z.literal("rejected"), commandId: CommandIdSchema, code: CommandRejectionCodeSchema, message: z.string().min(1) }),
]).superRefine((result, context) => {
  if (result.state !== "applied" && result.state !== "already-applied") return;
  const affectsSettings = result.affectedTargets.some((target) => target.family === "settings");
  const affectsProtected = result.affectedTargets.some((target) => target.family === "protected-settings");
  if ((affectsSettings && result.restartRequired === undefined)
    || (affectsProtected && result.restartRequired !== false)
    || (!affectsSettings && !affectsProtected && result.restartRequired !== undefined)) {
    context.addIssue({ code: "custom", path: ["restartRequired"], message: "restart decision requires its exact settings target" });
  }
});

export function commandNoChangeResultMatches(request: DashboardCommandRequest, result: CommandResult): boolean {
  if (result.state !== "applied" && result.state !== "already-applied" || result.noChange === undefined) return true;
  return request.family === "notification" && "members" in request.target && request.target.matchingCount === 0;
}

export const CommandAuditRecordSchema = z.strictObject({
  auditId: CommandAuditIdSchema,
  request: CommandRequestSchema,
  result: CommandResultSchema,
  completedAt: IsoInstantSchema,
  /** `before` admits 0 because the first pool plan moves 0 → 1. */
  versionChanges: z.array(z.strictObject({ target: CommandTargetReferenceSchema, before: NonNegativeIntSchema, after: PositiveIntSchema })),
  affectedDependencyIds: z.array(DependencyIdSchema),
  writeResolution: WriteIntentRecordSchema.optional(),
  parkedWriteCheck: ParkedWriteCheckAcknowledgementSchema.optional(),
}).superRefine((audit, context) => {
  if (audit.result.state === "pending") context.addIssue({ code: "custom", path: ["result"], message: "pending-command-cannot-have-terminal-audit" });
  const request = audit.request;
  if (audit.parkedWriteCheck !== undefined && (request.type !== "check-parked-write" || audit.result.state !== "applied"
    || audit.parkedWriteCheck.result.commandId !== request.commandId || audit.parkedWriteCheck.result.requestedBy !== request.requestedBy
    || canonicalJsonStringify(audit.parkedWriteCheck.result.target) !== canonicalJsonStringify(request.target))) {
    context.addIssue({ code: "custom", path: ["parkedWriteCheck"], message: "a parked-write check result belongs to its exact applied check command" });
  }
  if (!commandNoChangeResultMatches(request, audit.result)) context.addIssue({ code: "custom", path: ["result", "noChange"], message: "no-change result requires the exact empty notification collection request" });
  if ((audit.result.state === "applied" || audit.result.state === "already-applied") && audit.result.noChange !== undefined
    && (audit.versionChanges.length !== 0 || audit.affectedDependencyIds.length !== 0 || audit.writeResolution !== undefined)) {
    context.addIssue({ code: "custom", path: ["versionChanges"], message: "a no-change notification audit cannot record effects" });
  }
  const resolved = request.family === "run" && (request.type === "recheck-write" || request.type === "resolve-write-absent" || request.type === "fail-read-back") && audit.result.state === "applied";
  if (!resolved) {
    if (audit.writeResolution !== undefined) context.addIssue({code:"custom",path:["writeResolution"],message:"resolution acknowledgement requires an applied resolution command"});
    return;
  }
  const intent = audit.writeResolution;
  if (request.type !== "resolve-write-absent" || intent?.status === "parked") {
    if (intent?.status !== "parked" || intent.recheck?.commandId !== request.commandId
      || intent.recheck.auditId !== audit.auditId || intent.recheck.requestedAt !== audit.completedAt) {
      context.addIssue({ code: "custom", path: ["writeResolution"], message: "applied recheck requires its immutable request acknowledgement" });
    }
    return;
  }
  if (intent === undefined || (intent.status !== "committed" && intent.status !== "retryable") || intent.resolution === undefined
    || intent.resolution.commandId !== request.commandId || intent.resolution.auditId !== audit.auditId
    || intent.resolution.resolvedAt !== audit.completedAt) context.addIssue({code:"custom",path:["writeResolution"],message:"applied resolution requires its complete immutable settlement acknowledgement"});
});

/** Internal persistence for lifecycle idempotency, deliberately separate from the product command union: it cannot be submitted through the command kernel and carries no run input. */
export const RunLifecycleCommandOperationSchema = z.enum([
  "application-admission",
  "delegation-invocation",
  "delegation-admission",
  "delegation-settlement",
  "delegation-retry",
  "delegation-refresh",
  "create",
  "claim-next",
  "transition",
  "recover-crash",
  "renew-claim",
  "worker-transition",
  "pause",
  "resume",
  "acknowledge-pause",
  "terminalize",
  "requeue",
  "retry",
  "recover",
  "delete",
  "purge",
  "clear-history",
]);

export const RunLifecycleCommandFenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("version"), expectedVersion: PositiveIntSchema }),
  z.strictObject({
    kind: z.literal("claim"),
    workerId: WorkerIdSchema,
    claimGeneration: PositiveIntSchema,
  }),
  z.strictObject({
    kind: z.literal("terminal"),
    expectedVersion: PositiveIntSchema,
    workerId: WorkerIdSchema,
    claimGeneration: PositiveIntSchema,
  }),
]);

export const RunLifecycleCommandRecordSchema = z.strictObject({
  kind: z.literal("run-lifecycle"),
  commandId: CommandIdSchema,
  operation: RunLifecycleCommandOperationSchema,
  requestFingerprint: FingerprintSchema,
  request: JsonValueSchema,
  fence: RunLifecycleCommandFenceSchema,
  recordedAt: IsoInstantSchema,
});

export const RunLifecycleCommandResultIdentitySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("application"), runtimeGeneration: PositiveIntSchema }),
  z.strictObject({ kind: z.literal("run"), runId: RunIdSchema, appliedVersion: PositiveIntSchema,
    continuation: RunContinuationSchema.optional(),
    terminal: z.strictObject({ outcome: z.enum(["cancelled", "discarded", "superseded"]), endedAt: IsoInstantSchema }).optional(),
  }),
  z.strictObject({ kind: z.literal("deletion"), runIds: z.array(RunIdSchema).min(1) }),
  z.strictObject({ kind: z.literal("history-deletion"), runIds: z.array(RunIdSchema) }),
  z.strictObject({
    kind: z.literal("purge"),
    evidenceClass: z.string().min(1),
    purged: NonNegativeIntSchema,
  }),
]);

export const RunLifecycleCommandAuditRecordSchema = z.strictObject({
  kind: z.literal("run-lifecycle"),
  auditId: CommandAuditIdSchema,
  request: RunLifecycleCommandRecordSchema,
  result: RunLifecycleCommandResultIdentitySchema,
  completedAt: IsoInstantSchema,
});

export const AuthorityCommandRecordSchema = z.union([
  CommandRequestSchema,
  RunLifecycleCommandRecordSchema,
]);

export const AuthorityCommandAuditRecordSchema = z.union([
  CommandAuditRecordSchema,
  RunLifecycleCommandAuditRecordSchema,
]);
