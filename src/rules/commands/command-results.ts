import { z } from "zod";
import { FailureResolutionTargetSchema } from "../../models/trust/failure-resolution.js";
import { ProtectedSettingsReceiptEntriesSchema } from "../../models/config/protected-settings.js";
import { ActorIdSchema, CommandIdSchema, FingerprintSchema, GateIdSchema, IntakeSessionIdSchema, IsoInstantSchema,
  NonNegativeIntSchema, NotificationIdSchema, PositiveIntSchema, RunIdSchema, RunSessionIdSchema, StartPlanIdSchema, WorkerIdSchema, WorkflowIdSchema } from "../identity/ids.js";
import { RowRevisionSchema } from "../../models/dashboard/primitives.js";
import { SettingsApplyRejectionCodeSchema } from "../../models/config/settings.js";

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
  "RUN_CANCEL_SAVE_UNRESOLVED",
  "RUN_DELETE_SAVE_UNRESOLVED",
  "RUN_START_FAILED",
  "RUN_START_PLAN_EXPIRED",
  "RUN_START_ITEM_RAN_AGAIN",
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
  ...SettingsApplyRejectionCodeSchema.options,
  "active-version-blockers",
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

const LandingFields = z.strictObject({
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
});
type Landing = z.output<typeof LandingFields>;

function validateProtectedTarget(result: Landing, context: z.RefinementCtx) {
  const protectedTargets = result.affectedTargets.filter((target) => target.family === "protected-settings");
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
}

function hasSettingsFields(result: Landing) {
  return result.restartRequired !== undefined || result.settingsRevision !== undefined
    || result.settingsFingerprint !== undefined || result.revision !== undefined || result.entries !== undefined;
}

function validateSettings(result: Landing, context: z.RefinementCtx) {
  const settingsTargets = result.affectedTargets.filter((target) => target.family === "settings");
  if (settingsTargets.length === 0 && !result.affectedTargets.some(target => target.family === "protected-settings")) {
    if (hasSettingsFields(result)) {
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
  validateProtectedTarget(result, context);
}

const CommandLandingResultSchema = LandingFields.superRefine((result, context) => {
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
  validateSettings(result, context);
});

export const CommandResultSchema = z.discriminatedUnion("state", [
  CommandLandingResultSchema,
  z.strictObject({ state: z.literal("pending"), commandId: CommandIdSchema }),
  z.strictObject({ state: z.literal("confirmation-required"), commandId: CommandIdSchema, warningDigest: FingerprintSchema, message: z.string().min(1) }),
  z.strictObject({ state: z.literal("conflict"), commandId: CommandIdSchema, currentVersion: NonNegativeIntSchema, message: z.string().min(1) }),
  z.strictObject({ state: z.literal("rejected"), commandId: CommandIdSchema, code: CommandRejectionCodeSchema, message: z.string().min(1),
    activeEntry: PositiveIntSchema.optional() }),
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
