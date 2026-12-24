import { sha256Hex } from "../../rules/validation/sha256.js";
import type { RunCheckpointRecord } from "../workflow/checkpoint.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  FingerprintSchema, IsoInstantSchema, ItemIdSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema, WorkerIdSchema,
  WorkflowIdSchema, WriteIntentIdSchema, TraceIdSchema, WriteAttemptIdSchema, FailureIdSchema, CommandIdSchema,
  ActorIdSchema, GateIdSchema,
} from "../../rules/identity/ids.js";
import { LedgerEntryPayloadSchema } from "../../rules/runs/ledger.js";
import { NoteWireSchema, SpanEventWireSchema, type SpanEventWire } from "./span-wire.js";
import { WriteIntentRecordSchema } from "../../rules/write-safety/write-safety.js";
import { RecoveryActivitySchema } from "../run/recovery-activity.js";
import { DebugEventSchema } from "./timeline-diagnostics.js";

export * from "./timeline-diagnostics.js";

export const TimelineCheckpointReferenceSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  itemId: ItemIdSchema,
  nodeId: NodeIdSchema,
  attempt: PositiveIntSchema,
  claimGeneration: PositiveIntSchema,
  runId: RunIdSchema,
  outputDigest: FingerprintSchema,
  writtenAt: IsoInstantSchema,
});

const { proof: _proof, ...ledgerFields } = LedgerEntryPayloadSchema.shape;
const ConfirmedOperationFactsSchema = z.strictObject(ledgerFields);
export const TimelinePayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workbook-reference-row-selected"), runId: RunIdSchema, workflow: WorkflowIdSchema,
    attempt: PositiveIntSchema, traceId: TraceIdSchema, gateId: GateIdSchema, commandId: CommandIdSchema,
    referenceDigest: FingerprintSchema, checkpointDigest: FingerprintSchema, key: z.string().min(1),
    sheetId: z.string().min(1), rowId: z.string().min(1), at: IsoInstantSchema }),
  z.strictObject({ kind: z.literal("workbook-write-recorded"), runId: RunIdSchema, workflow: WorkflowIdSchema,
    attempt: PositiveIntSchema, traceId: TraceIdSchema, claimGeneration: PositiveIntSchema, libraryId: z.string().min(1),
    operationId: z.string().min(1), receiptDigest: FingerprintSchema, at: IsoInstantSchema, resolvedBy: CommandIdSchema.optional() }),
  RecoveryActivitySchema.extend({ kind: z.literal("recovery-activity-started") }),
  RecoveryActivitySchema.extend({ kind: z.literal("recovery-activity-ended"), endedAt: IsoInstantSchema,
    settlement: z.strictObject({ after: WriteIntentRecordSchema, proofDigest: FingerprintSchema,
      checkpoint: TimelineCheckpointReferenceSchema.optional(), checkpointDigest: FingerprintSchema.optional(), digest: FingerprintSchema }).optional() }),
  z.strictObject({
    kind: z.literal("write-parked"), runId: RunIdSchema, workflow: WorkflowIdSchema,
    attempt: PositiveIntSchema, traceId: TraceIdSchema, nodeId: NodeIdSchema,
    writeIntentId: WriteIntentIdSchema, generation: PositiveIntSchema,
  }),
  z.strictObject({
    kind: z.literal("failure-resolution"), runId: RunIdSchema, workflow: WorkflowIdSchema,
    failureId: FailureIdSchema, commandId: CommandIdSchema, actorId: ActorIdSchema,
    action: z.enum(["resolve", "reopen"]), annotationVersion: PositiveIntSchema.min(2),
    at: IsoInstantSchema,
  }),
  z.strictObject({ kind: z.literal("debug"), event: DebugEventSchema }),
  z.strictObject({ kind: z.literal("span"), event: SpanEventWireSchema }),
  z.strictObject({ kind: z.literal("note"), note: NoteWireSchema }),
  z.strictObject({
    kind: z.enum(["checkpoint-replayed", "checkpoint-recorded"]),
    runId: RunIdSchema,
    workflow: WorkflowIdSchema,
    attempt: PositiveIntSchema,
    claimGeneration: PositiveIntSchema,
    checkpoint: TimelineCheckpointReferenceSchema,
  }),
  z.strictObject({
    kind: z.literal("operation-confirmed"),
    facts: ConfirmedOperationFactsSchema,
    writeAttemptId: WriteAttemptIdSchema,
    proofDigest: FingerprintSchema,
    checkpoint: TimelineCheckpointReferenceSchema,
    spanOccurredAt: IsoInstantSchema,
  }),
]);

export const TimelineAppendSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: z.uuid(),
  workflow: WorkflowIdSchema.optional(),
  scope: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("run"), runId: RunIdSchema }),
    z.strictObject({ kind: z.literal("worker"), workerId: WorkerIdSchema }),
    z.strictObject({ kind: z.literal("transport"), connectionId: z.string().min(1).max(128) }),
    z.strictObject({ kind: z.literal("client"), clientId: z.string().min(1).max(128) }),
  ]),
  occurredAt: IsoInstantSchema,
  recordedAt: IsoInstantSchema,
  retentionDate: z.iso.date(),
  payload: TimelinePayloadSchema,
  source: z.strictObject({ kind: z.literal("native") }),
}).superRefine((record, context) => {
  const payload = record.payload;
  if (payload.kind === "debug") return;
  if (payload.kind === "workbook-reference-row-selected" && (record.occurredAt !== payload.at || record.recordedAt !== payload.at)) {
    context.addIssue({ code: "custom", message: "reference row choices must retain their exact recorded time" });
  }
  if (payload.kind === "recovery-activity-started" || payload.kind === "recovery-activity-ended") {
    const at = payload.kind === "recovery-activity-started" ? payload.openedAt : payload.endedAt;
    if (record.occurredAt !== at || record.recordedAt !== at || Date.parse(at) < Date.parse(payload.openedAt)
      || (payload.kind === "recovery-activity-started" && record.eventId !== payload.activityId)) {
      context.addIssue({ code: "custom", message: "recovery activity must bind its actual operation time and identity" });
    }
  }
}).superRefine((record, context) => {
  const payload = record.payload;
  if (payload.kind === "debug") return;
  const runId = payload.kind === "note" ? ("runId" in payload.note ? payload.note.runId : undefined) : payload.kind === "span"
    ? ("runId" in payload.event ? payload.event.runId : undefined)
    : payload.kind === "operation-confirmed" ? payload.facts.runId : payload.runId;
  const workflow = payload.kind === "note" ? payload.note.workflow : payload.kind === "span" ? payload.event.workflow
    : payload.kind === "operation-confirmed" ? payload.facts.workflowId : payload.workflow;
  if (record.workflow !== workflow
    || (runId === undefined ? record.scope.kind !== "worker"
      : record.scope.kind !== "run" || record.scope.runId !== runId)) {
    context.addIssue({ code: "custom", message: "timeline scope must match its exact event identity" });
  }
}).superRefine((record, context) => {
  const payload = record.payload;
  if (payload.kind === "failure-resolution" && (record.occurredAt !== payload.at
    || record.recordedAt !== payload.at || record.source.kind !== "native")) {
    context.addIssue({ code: "custom", message: "failure resolution must bind its command time and native source" });
  }
  if (payload.kind === "note" && (record.occurredAt !== payload.note.ts
    || (record.scope.kind === "worker" && (!("workerId" in payload.note) || record.scope.workerId !== payload.note.workerId)))) {
    context.addIssue({ code: "custom", message: "timeline note identity mismatch" });
  }
  if (payload.kind === "span") {
    if (record.occurredAt !== payload.event.ts || (record.scope.kind === "worker"
      && (!("workerId" in payload.event) || record.scope.workerId !== payload.event.workerId))) {
      context.addIssue({ code: "custom", message: "timeline time/worker must match its span" });
    }
  }
}).superRefine((record, context) => {
  const payload = record.payload;
  if (payload.kind === "checkpoint-recorded" && (payload.checkpoint.runId !== payload.runId
    || payload.checkpoint.workflowId !== payload.workflow || payload.checkpoint.attempt !== payload.attempt
    || payload.checkpoint.claimGeneration !== payload.claimGeneration || record.occurredAt !== payload.checkpoint.writtenAt)) {
    context.addIssue({ code: "custom", message: "recorded checkpoint must bind its original execution and time" });
  }
  if (payload.kind === "checkpoint-replayed" && (payload.checkpoint.workflowId !== payload.workflow
    || payload.checkpoint.attempt > payload.attempt)) {
    context.addIssue({ code: "custom", message: "checkpoint replay must reference the same workflow and a prior or current attempt" });
  }
}).superRefine((record, context) => {
  const payload = record.payload;
  if (payload.kind === "operation-confirmed") {
    if (record.occurredAt !== payload.facts.confirmedAt
      || payload.checkpoint.runId !== payload.facts.runId
      || payload.checkpoint.workflowId !== payload.facts.workflowId
      || payload.checkpoint.itemId !== payload.facts.itemId
      || payload.checkpoint.attempt !== payload.facts.attempt) {
      context.addIssue({ code: "custom", message: "confirmed history must bind its exact checkpoint and confirmation" });
    }
  }
});

export const TimelineEventRecordSchema = TimelineAppendSchema.safeExtend({ cursor: PositiveIntSchema });
export type TimelineAppend = z.infer<typeof TimelineAppendSchema>;
export type TimelineEventRecord = z.infer<typeof TimelineEventRecordSchema>;

export function timelineAppendContent(record: TimelineEventRecord): string {
  const { cursor: _cursor, ...content } = record;
  return canonicalJsonStringify(content);
}

const TimelineSpanTypeSchema = z.enum([
  "run.queued", "run.claimed", "run.requeued", "span.started", "span.ended",
  "gate.opened", "gate.resolved", "transaction.previewed", "transaction.fenced", "data.observed",
] satisfies SpanEventWire["t"][]);

export const TimelinePageRequestSchema = z.strictObject({
  after: z.number().int().nonnegative().default(0),
  through: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(1000).default(500),
  runId: RunIdSchema.optional(),
  workflow: WorkflowIdSchema.optional(),
  spanTypes: z.array(TimelineSpanTypeSchema).min(1).max(TimelineSpanTypeSchema.options.length).optional(),
});

export class TimelineDiagnosticBudgetError extends Error {
  constructor() {
    super("timeline-diagnostic-cap-exceeded");
    this.name = "TimelineDiagnosticBudgetError";
  }
}

type TimelineAppendResult = Readonly<{ state: "inserted" | "existing"; record: TimelineEventRecord }>
  | Readonly<{ state: "queued" }>;

export interface TimelineRepository {
  withReadSnapshot<T>(read: () => T): T;
  append(input: unknown): TimelineAppendResult;
  get(eventId: string, runId?: string): TimelineEventRecord | undefined;
  page(input: z.input<typeof TimelinePageRequestSchema>): readonly TimelineEventRecord[];
  highWaterMark(): number;

  pruneLogs(pruning: Readonly<{ timelineBefore?: string; debugBefore?: string }>): void;
}

export function timelineCheckpointReference(checkpoint: RunCheckpointRecord) {
  return { workflowId: checkpoint.workflowId, itemId: checkpoint.itemId, nodeId: checkpoint.nodeId,
    attempt: checkpoint.attempt, claimGeneration: checkpoint.claimGeneration,
    runId: checkpoint.runId, outputDigest: sha256Hex(canonicalJsonStringify(checkpoint.output)), writtenAt: checkpoint.writtenAt };
}
