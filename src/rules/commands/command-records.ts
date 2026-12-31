import { z } from "zod";
import { RunContinuationSchema } from "../../models/run/continuation.js";
import { WriteIntentRecordSchema } from "../write-safety/write-safety.js";
import {
  CommandAuditIdSchema, CommandIdSchema, DependencyIdSchema, FingerprintSchema, IsoInstantSchema,
  NonNegativeIntSchema, PositiveIntSchema, RunIdSchema, WorkerIdSchema,
} from "../identity/ids.js";
import { JsonValueSchema, canonicalJsonStringify } from "../validation/canonical-json.js";
import type { CommandResult, DashboardCommandRequest } from "./commands.js";
import { CommandRequestSchema } from "./families/request.js";
import { ParkedWriteCheckAcknowledgementSchema } from "./families/worker.js";
import { RunLifecycleOperationSchema } from "../../models/run/lifecycle-command.js";
import { RunOutcomeSchema } from "../../models/run/lifecycle-vocabulary.js";
import { CommandResultSchema, CommandTargetReferenceSchema } from "./command-results.js";

export {
  CommandTargetReferenceSchema, CommandRejectionCodeSchema, NotificationCommandReceiptSchema,
  CommandResultSchema, RunWorkerStartupFailureSchema, type RunWorkerStartupFailure,
} from "./command-results.js";

export function commandNoChangeResultMatches(request: DashboardCommandRequest, result: CommandResult): boolean {
  if (result.state !== "applied" && result.state !== "already-applied" || result.noChange === undefined) return true;
  return request.family === "notification" && "members" in request.target && request.target.matchingCount === 0;
}

const AuditFields = z.strictObject({
  auditId: CommandAuditIdSchema,
  request: CommandRequestSchema,
  result: CommandResultSchema,
  completedAt: IsoInstantSchema,
  versionChanges: z.array(z.strictObject({ target: CommandTargetReferenceSchema, before: NonNegativeIntSchema, after: PositiveIntSchema })),
  affectedDependencyIds: z.array(DependencyIdSchema),
  writeResolution: WriteIntentRecordSchema.optional(),
  cancelledSave: z.strictObject({ before: WriteIntentRecordSchema, attemptDigest: FingerprintSchema,
    attemptsDigest: FingerprintSchema, receiptDigest: FingerprintSchema, runDigest: FingerprintSchema }).optional(),
  parkedWriteCheck: ParkedWriteCheckAcknowledgementSchema.optional(),
});
type Audit = z.output<typeof AuditFields>;

function validateWriteAcknowledgement(audit: Audit, context: z.RefinementCtx) {
  const request = audit.request;
  const intent = audit.writeResolution;
  if (request.type !== "resolve-write-absent" || intent?.status === "parked") {
    if (intent?.status !== "parked" || intent.recheck?.commandId !== request.commandId
      || intent.recheck.auditId !== audit.auditId || intent.recheck.requestedAt !== audit.completedAt) {
      context.addIssue({ code: "custom", path: ["writeResolution"], message: "applied recheck requires its immutable request acknowledgement" });
    }
    return;
  }
  validateSettlement(audit, context);
}

function validateSettlement(audit: Audit, context: z.RefinementCtx) {
  const { request, writeResolution: intent } = audit;
  if (intent === undefined || (intent.status !== "committed" && intent.status !== "retryable") || intent.resolution === undefined
    || intent.resolution.commandId !== request.commandId || intent.resolution.auditId !== audit.auditId
    || intent.resolution.resolvedAt !== audit.completedAt) context.addIssue({code:"custom",path:["writeResolution"],message:"applied resolution requires its complete immutable settlement acknowledgement"});
}

function validateWriteResolution(audit: Audit, context: z.RefinementCtx) {
  const request = audit.request;
  const resolved = request.family === "run" && (request.type === "recheck-write" || request.type === "resolve-write-absent" || request.type === "fail-read-back") && audit.result.state === "applied";
  if (audit.cancelledSave !== undefined && (!resolved || request.type === "fail-read-back" || audit.versionChanges.length !== 0
    || audit.writeResolution?.status !== "parked" || audit.cancelledSave.before.status !== "parked" || audit.cancelledSave.before.recheck !== undefined)) {
    context.addIssue({ code: "custom", path: ["cancelledSave"], message: "cancelled save requires a read-only answer" });
  }
  if (!resolved) {
    if (audit.writeResolution !== undefined) context.addIssue({code:"custom",path:["writeResolution"],message:"resolution acknowledgement requires an applied resolution command"});
    return;
  }
  validateWriteAcknowledgement(audit, context);
}

function validateEmptyCollection(audit: Audit, context: z.RefinementCtx) {
  const request = audit.request;
  if (!commandNoChangeResultMatches(request, audit.result)) context.addIssue({ code: "custom", path: ["result", "noChange"], message: "no-change result requires the exact empty notification collection request" });
  if ((audit.result.state === "applied" || audit.result.state === "already-applied") && audit.result.noChange !== undefined
    && (audit.versionChanges.length !== 0 || audit.affectedDependencyIds.length !== 0 || audit.writeResolution !== undefined)) {
    context.addIssue({ code: "custom", path: ["versionChanges"], message: "a no-change notification audit cannot record effects" });
  }
}

export const CommandAuditRecordSchema = AuditFields.superRefine((audit, context) => {
  if (audit.result.state === "pending") context.addIssue({ code: "custom", path: ["result"], message: "pending-command-cannot-have-terminal-audit" });
  const request = audit.request;
  if (audit.parkedWriteCheck !== undefined && (request.type !== "check-parked-write" || audit.result.state !== "applied"
    || audit.parkedWriteCheck.result.commandId !== request.commandId || audit.parkedWriteCheck.result.requestedBy !== request.requestedBy
    || canonicalJsonStringify(audit.parkedWriteCheck.result.target) !== canonicalJsonStringify(request.target))) {
    context.addIssue({ code: "custom", path: ["parkedWriteCheck"], message: "a parked-write check result belongs to its exact applied check command" });
  }
  validateEmptyCollection(audit, context);
  validateWriteResolution(audit, context);
});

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
  operation: RunLifecycleOperationSchema,
  requestFingerprint: FingerprintSchema,
  request: JsonValueSchema,
  fence: RunLifecycleCommandFenceSchema,
  recordedAt: IsoInstantSchema,
});

export const RunLifecycleCommandResultIdentitySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("application"), runtimeGeneration: PositiveIntSchema }),
  z.strictObject({ kind: z.literal("run"), runId: RunIdSchema, appliedVersion: PositiveIntSchema,
    continuation: RunContinuationSchema.optional(),
    terminal: z.strictObject({ outcome: RunOutcomeSchema.extract(["cancelled", "discarded", "superseded"]), endedAt: IsoInstantSchema }).optional(),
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
