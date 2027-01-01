import { CatalogedError } from "../../models/failures/cataloged-error.js";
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
import { SavedWriteAnswerRequestSchema } from "./families/run.js";
import { GateArmAnswerRequestSchema, IdentityGateAnswerRequestSchema } from "./families/gate.js";
import { MarkedProtectedSettingsCommandRequestSchema, ProtectedSettingsCommandRequestSchema, SettingsCommandFamilyRequestSchema } from "./families/settings.js";
import { MAX_WORKERS_PER_WORKFLOW, PlannedWorkerCountSchema } from "./families/worker.js";
import { COMMAND_ACTIONS_BY_FAMILY, CommandActionSchema, CommandFamilySchema } from "./command-actions.js";

export { CommandActionSchema, CommandFamilySchema };
export { RunDisplayNameSchema } from "../../models/run/display-name.js";
export { OperatorReasonSchema } from "./families/envelope.js";
export { CommandRequestSchema } from "./families/request.js";
export { type SavedWriteAnswerRequest, SavedWriteAnswerRequestSchema, WorkbookRowChoiceTargetSchema,
  WorkbookReferenceRowChoiceTargetSchema, RunCommandRequestSchema, SaveCheckEvidenceSchema } from "./families/run.js";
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

export class CommandIdReusedError extends CatalogedError<"COMMAND_ID_REUSED"> {
  constructor(commandId: string) {
    super("COMMAND_ID_REUSED", { disposition: "invalid", retryable: false, wireText: "catalog" }, `command id ${commandId} was reused with different content`);
    this.name = "CommandIdReusedError";
  }
}

export class CommandIdentityConflictError extends Error {
  constructor(message = "command-divergent: command identity belongs to a different command") {
    super(message);
    this.name = "CommandIdentityConflictError";
  }
}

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

export const COMMAND_FAMILY_REGISTRY = deepFreeze(CommandFamilyRegistrySchema.parse(
  Object.entries(COMMAND_ACTIONS_BY_FAMILY).map(([family, actions]) => ({
    family,
    actions,
    effects: actions.map(action => COMMAND_EFFECT_BY_ACTION[CommandActionSchema.parse(action)]),
  })),
));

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
export const DashboardCommandRequestSchema = z.union([CommandRequestSchema, IdentityGateAnswerRequestSchema, GateArmAnswerRequestSchema, SavedWriteAnswerRequestSchema]);
export type DashboardCommandRequest = z.infer<typeof DashboardCommandRequestSchema>;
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
