import { z } from "zod";
import { DebugEventSchema, TimelineAppendSchema, TimelineEventRecordSchema, type TimelineEventRecord } from "../../../models/events/timeline.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";

export const LOG_DATABASE_NAMES = Object.freeze(["timeline", "dashboard"] as const);
export const PROFILE_LOG_FILES = Object.freeze(LOG_DATABASE_NAMES.flatMap(name =>
  ["", "-wal", "-shm", "-journal"].map(suffix => `${name}.db${suffix}`)));

const LogDateSchema = z.iso.date();
/** One request to the log writer; it assigns each appended row its log cursor. */
export const LogMutationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("append"), record: TimelineAppendSchema.refine(
    record => record.payload.kind !== "operation-confirmed", { message: "operation-confirmed is state evidence" }) }),
  z.strictObject({ kind: z.literal("prune"), timelineBefore: LogDateSchema.optional(), debugBefore: LogDateSchema.optional() }),
  z.strictObject({ kind: z.literal("purge-runs"), runIds: z.array(RunIdSchema).min(1) }),
]);
export type LogMutation = z.infer<typeof LogMutationSchema>;

export const LOG_BATCH_SIZE = 50;

export function isLiveRunNote(record: TimelineEventRecord): boolean {
  if (record.source.kind !== "native" || record.scope.kind !== "run" || record.payload.kind !== "note") return false;
  const { note } = record.payload;
  return "runId" in note && note.level === "step" && note.action === undefined
    && note.confirmedAction === undefined && note.recoveryActivityId === undefined;
}

export const DebugTimelineAppendSchema = TimelineAppendSchema.safeExtend({
  payload: z.strictObject({ kind: z.literal("debug"), event: DebugEventSchema }),
});
export type DebugTimelineAppend = z.infer<typeof DebugTimelineAppendSchema>;
export function assertSameClientDebugReport(record: DebugTimelineAppend, existing: TimelineEventRecord): void {
  if (existing.workflow !== record.workflow || canonicalJsonStringify(existing.scope) !== canonicalJsonStringify(record.scope)
    || canonicalJsonStringify(existing.payload) !== canonicalJsonStringify(record.payload)) throw new Error("debug-report-identity-conflict");
}
const DebugLogMutationSchema = z.strictObject({ kind: z.literal("append-debug"), record: DebugTimelineAppendSchema });
const WriterLogMutationSchema = z.union([LogMutationSchema, DebugLogMutationSchema]);
export type WriterLogMutation = z.infer<typeof WriterLogMutationSchema>;
export const DebugAppendResultSchema = z.enum([
  "inserted", "existing", "budget-full", "debug-report-identity-conflict", "timeline-event-identity-conflict",
  "timeline-event-owner-missing", "timeline-event-owner-mismatch",
]);
export type DebugAppendResult = z.infer<typeof DebugAppendResultSchema>;
export const DebugAppendRefusalSchema = DebugAppendResultSchema.exclude(["inserted", "existing", "budget-full"]);

export class WorkerLogChannelError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "worker-log-channel-failed", { cause });
    this.name = "WorkerLogChannelError";
  }
}

const sequence = z.number().int().positive();
export const LogWriterRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("append"), sequence, mutation: WriterLogMutationSchema }),
  z.strictObject({ kind: z.enum(["flush", "reconcile", "close"]), sequence }),
  z.strictObject({ kind: z.literal("state-version"), id: sequence }),
]);
export type LogWriterRequest = z.infer<typeof LogWriterRequestSchema>;
export const LogWriterReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready") }),
  z.strictObject({ kind: z.literal("state-version"), id: sequence, version: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("committed"), through: sequence,
    debug: z.array(z.strictObject({ sequence, eventId: z.uuid(), result: DebugAppendResultSchema })),
    notes: z.array(TimelineEventRecordSchema.refine(isLiveRunNote)).max(LOG_BATCH_SIZE) }),
]);
export const LogWriterStartSchema = z.strictObject({ statePath: z.string().min(1), root: z.string().min(1), maxWaitMs: z.number().int().positive(), through: z.number().int().nonnegative() });
