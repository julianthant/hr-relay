import { z } from "zod";
import { RunDisplayNameSchema } from "../../models/run/display-name.js";
import { markProtectedSettingsPatch } from "../../models/config/protected-settings.js";
import { ActorIdSchema, FingerprintSchema } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { deepFreeze } from "../validation/immutability.js";
import { sha256Hex } from "../validation/sha256.js";
import { COMMAND_ASSISTANT_METADATA, COMMAND_EFFECT_BY_ACTION, CommandEffectClassSchema } from "./command-effects.js";
import { CommandAuditRecordSchema, CommandResultSchema } from "./command-records.js";
import { BulkRunCommandAcceptanceRecordSchema, BulkRunCommandOutcomeSchema, BulkRunCommandRequestSchema, BulkRunCommandResponseSchema } from "./families/bulk.js";
import { CommandEnvelopeFields } from "./families/envelope.js";
import { CommandRequestSchema } from "./families/request.js";
import { GateArmAnswerRequestSchema, IdentityGateAnswerRequestSchema } from "./families/gate.js";
import { MarkedProtectedSettingsCommandRequestSchema, ProtectedSettingsCommandRequestSchema, SettingsCommandFamilyRequestSchema } from "./families/settings.js";
import { MAX_WORKERS_PER_WORKFLOW, PlannedWorkerCountSchema, WorkerPauseCommandKindSchema, WorkerRemovalCommandKindSchema } from "./families/worker.js";
import { OcrRecordToggleCommandKindSchema } from "./families/ocr-review.js";
import { BasicRunCommandKindSchema } from "../../models/run/lifecycle-command.js";
import { WorkerBrowserCommandKindSchema } from "../../models/run/worker-control.js";
import { CollectionNotificationCommandKindSchema, SingleNotificationCommandKindSchema } from "../../models/notifications/notification-vocabulary.js";

export { RunDisplayNameSchema } from "../../models/run/display-name.js";
export { OperatorReasonSchema } from "./families/envelope.js";
export { CommandRequestSchema } from "./families/request.js";
export { WorkbookRowChoiceTargetSchema, WorkbookReferenceRowChoiceTargetSchema, RunCommandRequestSchema, SaveCheckEvidenceSchema } from "./families/run.js";
export { IntakeCommandRequestSchema } from "./families/intake.js";
export {
  ParkedWriteCheckTargetSchema, type ParkedWriteCheckTarget,
  ParkedWriteCheckResultSchema, type ParkedWriteCheckResult,
  ParkedWriteCheckAcknowledgementSchema, type ParkedWriteCheckAcknowledgement,
  PlannedWorkerCountSchema, WorkerBrowserCommandRequestSchema,
} from "./families/worker.js";
export { StartCommandRequestSchema } from "./families/start.js";
export { AssistantModelPreferenceCommandRequestSchema } from "./families/assistant-model-preference.js";
export { SettingsCommandRequestSchema, ProtectedSettingsCommandRequestSchema, MarkedProtectedSettingsCommandRequestSchema } from "./families/settings.js";
export { ApplicationCommandRequestSchema } from "./families/application.js";
export { GateCommandRequestSchema, IdentityGateAnswerRequestSchema, type IdentityGateAnswerRequest, GateArmAnswerRequestSchema, type GateArmAnswerRequest } from "./families/gate.js";
export { OcrReviewCommandRequestSchema } from "./families/ocr-review.js";
export { NotificationCommandRequestSchema } from "./families/notification.js";
export { WorkflowBatchCommandRequestSchema } from "./families/workflow-batch.js";
export { FailureResolutionCommandSchema, type FailureResolutionCommand } from "./families/failure-resolution.js";
export {
  AuthorityCommandAuditRecordSchema, AuthorityCommandRecordSchema, CommandAuditRecordSchema,
  CommandTargetReferenceSchema, CommandRejectionCodeSchema, NotificationCommandReceiptSchema,
  CommandResultSchema, commandNoChangeResultMatches, RunWorkerStartupFailureSchema,
  type RunWorkerStartupFailure, RunLifecycleCommandFenceSchema, RunLifecycleCommandRecordSchema,
  RunLifecycleCommandResultIdentitySchema, RunLifecycleCommandAuditRecordSchema,
} from "./command-records.js";
export {
  BulkRunCommandRequestSchema, BulkRunCommandOutcomeSchema, BulkRunCommandResponseSchema,
  BulkRunCommandAcceptanceRecordSchema, BulkParentCommandRecordSchema, StoredAuthorityCommandRecordSchema,
  deriveBulkRunCommandFingerprint,
} from "./families/bulk.js";
export {
  CommandEffectClassSchema, type CommandEffectClass, commandEffectClass, commandEffectIsWeaker,
  COMMAND_EFFECT_BY_ACTION, COMMAND_ASSISTANT_METADATA,
} from "./command-effects.js";

export const CommandEnvelopeSchema = z.strictObject(CommandEnvelopeFields);

export const AssistantActionBindingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proposal"), proposalId: z.uuid(), rowId: z.uuid() }),
  z.strictObject({ kind: z.enum(["session", "local-edit"]), actionId: z.uuid() }),
]);
export const AssistantCommandAttributionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unrecorded") }),
  z.strictObject({ kind: z.literal("assistant"), requestedBy: ActorIdSchema, profileId: z.uuid(), conversationId: z.uuid(), acceptedMessageId: z.uuid(), binding: AssistantActionBindingSchema }),
]);

/** A command id the caller sent again with different content: the caller's mistake, answered by name. */
export class CommandIdReusedError extends Error {
  readonly code = "COMMAND_ID_REUSED";
  constructor(commandId: string) {
    super(`command id ${commandId} was reused with different content`);
    this.name = "CommandIdReusedError";
  }
}

/** A durable command identity cannot be reused by another command or authority. */
export class CommandIdentityConflictError extends Error {
  constructor(message = "command-divergent: command identity belongs to a different command") {
    super(message);
    this.name = "CommandIdentityConflictError";
  }
}

export const CommandFamilySchema = z.enum([
  "ocr-review",
  "application",
  "assistant-model-preference",
  "failure-resolution",
  "workflow-batch",
  "start",
  "intake",
  "worker-browser",
  "settings",
  "run",
  "gate",
  "notification",
]);

export const CommandActionSchema = z.enum([
  "correct-ocr-record", ...OcrRecordToggleCommandKindSchema.options, "add-ocr-record",
  "pause-all",
  "pause-all-and-quit",
  "check-parked-write",
  "set-assistant-model-preference",
  "annotate-failure",
  "set-batch-grouping",
  "start-run",
  "inspect-intake",
  "confirm-intake-mapping",
  "correct-intake-row",
  "exclude-intake-row",
  "validate-intake",
  "enqueue-intake-manifest",
  "plan-worker-count",
  "spawn-worker",
  "stop-worker",
  ...WorkerRemovalCommandKindSchema.options,
  ...WorkerPauseCommandKindSchema.options,
  ...WorkerBrowserCommandKindSchema.options,
  "apply-settings",
  "apply-protected-settings",
  ...BasicRunCommandKindSchema.options,
  "recover-run",
  "rename",
  "delete",
  "recheck-write",
  "resolve-write-absent",
  "fail-read-back",
  "resolve-workbook-row",
  "resolve-workbook-reference-row",
  "resolve-gate",
  ...SingleNotificationCommandKindSchema.options,
  ...CollectionNotificationCommandKindSchema.options,
  "notification-clear",
]);

export function markSettingsCommand(command: unknown): z.infer<typeof SettingsCommandFamilyRequestSchema> {
  const parsed = SettingsCommandFamilyRequestSchema.parse(command);
  if (parsed.type === "apply-settings") return deepFreeze(parsed);
  const alreadyMarked = MarkedProtectedSettingsCommandRequestSchema.safeParse(parsed);
  if (alreadyMarked.success) return deepFreeze(alreadyMarked.data);
  const protectedCommand = ProtectedSettingsCommandRequestSchema.parse(parsed);
  return deepFreeze(MarkedProtectedSettingsCommandRequestSchema.parse({
    ...protectedCommand,
    payload: {
      ...protectedCommand.payload,
      entries: markProtectedSettingsPatch(protectedCommand.payload.entries),
    },
  }));
}

/** Crash recovery binds every canonical command-envelope field, not only the patch. */
export function deriveSettingsCommandFingerprint(command: unknown): string {
  const parsed = markSettingsCommand(command);
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:settings-command:v1\0${canonicalJsonStringify(parsed)}`,
  ));
}

export const CommandAdmissionRequestSchema = CommandRequestSchema.refine(
  request => request.type !== "plan-worker-count" || PlannedWorkerCountSchema.safeParse(request.payload.desiredWorkers).success,
  { path: ["payload", "desiredWorkers"], message: `Worker count must be at most ${MAX_WORKERS_PER_WORKFLOW}` },
).refine(request => request.type !== "recover-run", { path: ["type"], message: "Open Rerun to review unfinished steps." });

export const CommandFamilySpecSchema = z.strictObject({
  family: CommandFamilySchema,
  actions: z.array(CommandActionSchema).min(1),
  effects: z.array(CommandEffectClassSchema).min(1),
}).superRefine((spec, context) => {
  if (spec.effects.length !== spec.actions.length) {
    context.addIssue({ code: "custom", message: "each command action needs one effect class" });
  }
});

const COMMAND_ACTIONS_BY_FAMILY = {
  "ocr-review": ["correct-ocr-record", "discard-ocr-record", "restore-ocr-record", "add-ocr-record"],
  application: ["pause-all", "pause-all-and-quit"],
  "assistant-model-preference": ["set-assistant-model-preference"],
  "failure-resolution": ["annotate-failure"],
  "workflow-batch": ["set-batch-grouping"],
  start: ["start-run"],
  intake: ["inspect-intake", "confirm-intake-mapping", "correct-intake-row", "exclude-intake-row", "validate-intake", "enqueue-intake-manifest"],
  "worker-browser": ["plan-worker-count", "spawn-worker", "stop-worker", "remove-worker", "retry-worker", "pause-worker", "resume-worker", "refresh-browser", "reopen-browser", "check-parked-write"],
  settings: ["apply-settings", "apply-protected-settings"],
  run: ["retry", "recover-run", "pause", "resume", "cancel", "bump", "rename", "delete", "recheck-write", "resolve-write-absent", "fail-read-back", "resolve-workbook-row", "resolve-workbook-reference-row"],
  gate: ["resolve-gate"],
  notification: ["notification-read", "notification-unread", "notification-snooze", "notification-unsnooze", "notification-read-all", "notification-unread-all", "notification-snooze-all", "notification-unsnooze-all", "notification-clear"],
} as const satisfies Record<z.infer<typeof CommandFamilySchema>, readonly z.infer<typeof CommandActionSchema>[]>;

export const CommandFamilyRegistrySchema = z.array(CommandFamilySpecSchema).superRefine((entries, context) => {
  const families = entries.map(({ family }) => family);
  if (new Set(families).size !== families.length) {
    context.addIssue({ code: "custom", message: "command family registry families must be unique" });
  }
  for (const family of CommandFamilySchema.options) {
    const entry = entries.find((candidate) => candidate.family === family);
    if (entry === undefined) {
      context.addIssue({ code: "custom", message: `command family registry omits ${family}` });
      continue;
    }
    const expected = COMMAND_ACTIONS_BY_FAMILY[family];
    if (entry.actions.length !== expected.length || expected.some((action) => !entry.actions.includes(action))) {
      context.addIssue({ code: "custom", path: [entries.indexOf(entry), "actions"], message: `${family} command actions do not match the registered family` });
    }
    entry.actions.forEach((action, index) => {
      if (entry.effects[index] !== COMMAND_EFFECT_BY_ACTION[action]) {
        context.addIssue({ code: "custom", path: [entries.indexOf(entry), "effects", index], message: `${action} effect class does not match the canonical effect` });
      }
    });
  }
  const covered = entries.flatMap((entry) => entry.actions);
  if (covered.length !== CommandActionSchema.options.length
    || CommandActionSchema.options.some((action) => !covered.includes(action))) {
    context.addIssue({ code: "custom", message: "command family registry must include every action" });
  }
});

export const COMMAND_FAMILY_REGISTRY = deepFreeze(CommandFamilyRegistrySchema.parse([
  { family: "ocr-review", actions: ["correct-ocr-record", "discard-ocr-record", "restore-ocr-record", "add-ocr-record"] },
  { family: "application", actions: ["pause-all", "pause-all-and-quit"] },
  { family: "assistant-model-preference", actions: ["set-assistant-model-preference"] },
  { family: "failure-resolution", actions: ["annotate-failure"] },
  { family: "workflow-batch", actions: ["set-batch-grouping"] },
  { family: "start", actions: ["start-run"] },
  { family: "intake", actions: ["inspect-intake", "confirm-intake-mapping", "correct-intake-row", "exclude-intake-row", "validate-intake", "enqueue-intake-manifest"] },
  { family: "worker-browser", actions: ["plan-worker-count", "spawn-worker", "stop-worker", "remove-worker", "retry-worker", "pause-worker", "resume-worker", "refresh-browser", "reopen-browser", "check-parked-write"] },
  { family: "settings", actions: ["apply-settings", "apply-protected-settings"] },
  { family: "run", actions: ["retry", "recover-run", "pause", "resume", "cancel", "bump", "rename", "delete", "recheck-write", "resolve-write-absent", "fail-read-back", "resolve-workbook-row", "resolve-workbook-reference-row"] },
  { family: "gate", actions: ["resolve-gate"] },
  { family: "notification", actions: ["notification-read", "notification-unread", "notification-snooze", "notification-unsnooze", "notification-read-all", "notification-unread-all", "notification-snooze-all", "notification-unsnooze-all", "notification-clear"] },
].map((entry) => ({
  ...entry,
  effects: entry.actions.map((action) => COMMAND_EFFECT_BY_ACTION[CommandActionSchema.parse(action)]),
}))));

/** Run actions the assistant proposes through its own confirmed card. */
const assistantRunAction = (family: string, action: string) => family === "run" && (action === "pause" || action === "resume" || action === "cancel");

export function commandAssistantAvailability(isActive: (family: string, action: string) => boolean) {
  return COMMAND_FAMILY_REGISTRY.flatMap(family => family.actions.map(action => {
    const active = isActive(family.family, action);
    return {
      family: family.family, action, summary: COMMAND_ASSISTANT_METADATA[action], classification: COMMAND_EFFECT_BY_ACTION[action],
    availability: !active ? "unavailable" as const
      : family.family === "notification" || assistantRunAction(family.family, action) ? "available" as const : "handoff" as const,
    argumentProjection: family.family === "notification" ? ["reference"] : [],
    subject: family.family === "notification" || family.family === "workflow-batch" || family.family === "settings" || family.family === "worker-browser"
      ? "none" as const : "unbound" as const,
    reason: !active ? "owner-unavailable" as const
      : family.family === "notification" || assistantRunAction(family.family, action) ? "canonical-command" as const : "operator-interface-required" as const,
    };
  }));
}

export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;
export type CommandRequest = z.infer<typeof CommandRequestSchema>;
/** What the dashboard may send to `/api/v1/commands`: a kernel command, or an identity answer ingress resolves into one. */
export const DashboardCommandRequestSchema = z.union([CommandRequestSchema, IdentityGateAnswerRequestSchema, GateArmAnswerRequestSchema]);
export type DashboardCommandRequest = z.infer<typeof DashboardCommandRequestSchema>;
/** Start, or a run command that leaves work queued for a worker of its workflow; only these may carry workerStartup. */
export type CapacityRequest = Extract<CommandRequest, { family: "start" } | { family: "run" }>;
const QUEUEING_RUN_TYPES: ReadonlySet<string> = new Set(["resume", "retry"]);
export function needsWorkerCapacity(request: DashboardCommandRequest): request is CapacityRequest {
  return request.family === "start" || request.family === "run" && QUEUEING_RUN_TYPES.has(request.type);
}
export type CommandResult = z.infer<typeof CommandResultSchema>;
export type CommandAuditRecord = z.infer<typeof CommandAuditRecordSchema>;
export type RunDisplayName = z.infer<typeof RunDisplayNameSchema>;
export type BulkRunCommandRequest = z.infer<typeof BulkRunCommandRequestSchema>;
export type BulkRunCommandAcceptanceRecord = z.infer<typeof BulkRunCommandAcceptanceRecordSchema>;
export type BulkRunCommandOutcome = z.infer<typeof BulkRunCommandOutcomeSchema>;
export type BulkRunCommandResponse = z.infer<typeof BulkRunCommandResponseSchema>;
