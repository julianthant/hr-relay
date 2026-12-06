import { z } from "zod";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";

export const TimelineRowSchema = z.strictObject({
  cursor: z.number().int().positive(), id: z.string(), workflow: z.string().nullable(),
  run_id: z.string().nullable(), worker_id: z.string().nullable(), retention_date: z.string(),
  retention_class: z.enum(["ordinary", "confirmed-operation", "protected"]), payload_json: z.string(),
  kind: z.string(), occurred_at: z.string(), recorded_at: z.string(), operation_id: z.string().nullable(),
  operation_generation: z.number().int().positive().nullable(), confirmed_at: z.string().nullable(), system: z.string().nullable(),
});
export const DebugRowSchema = z.strictObject({
  cursor: z.number().int().positive(), id: z.string(), workflow: z.string().nullable(), run_id: z.string().nullable(),
  worker_id: z.string().nullable(), occurred_at: z.string(), recorded_at: z.string(), retention_date: z.string(),
  pinned: z.union([z.literal(0), z.literal(1)]), payload_json: z.string(),
});

type Row = z.infer<typeof TimelineRowSchema>;
type DebugRow = z.infer<typeof DebugRowSchema>;
type CommonColumns = Pick<Row, "cursor" | "id" | "workflow" | "run_id" | "worker_id" | "retention_date" | "recorded_at" | "occurred_at">;

function commonColumnsMatch(row: CommonColumns, record: TimelineEventRecord): boolean {
  return row.cursor === record.cursor && row.id === record.eventId && row.workflow === (record.workflow ?? null)
    && row.run_id === (record.scope.kind === "run" ? record.scope.runId : null)
    && row.worker_id === (record.scope.kind === "worker" ? record.scope.workerId : null)
    && row.retention_date === record.retentionDate && row.recorded_at === record.recordedAt && row.occurred_at === record.occurredAt;
}

function operationColumnsMatch(row: Row, record: TimelineEventRecord): boolean {
  const facts = record.payload.kind === "operation-confirmed" ? record.payload.facts : undefined;
  return row.operation_id === (facts?.writeIntentId ?? null) && row.operation_generation === (facts?.intentGeneration ?? null)
    && row.confirmed_at === (facts?.confirmedAt ?? null) && row.system === (facts?.system ?? null)
    && (row.retention_class === "confirmed-operation") === (facts !== undefined);
}

/** Whether a stored timeline row's mirrored columns agree with its payload record. */
export function timelineRowMatches(row: Row, record: TimelineEventRecord, retentionClass: Row["retention_class"]): boolean {
  return commonColumnsMatch(row, record)
    && row.kind === (record.payload.kind === "span" ? record.payload.event.t : record.payload.kind)
    && row.retention_class === retentionClass && operationColumnsMatch(row, record);
}

/** Whether a stored debug row's mirrored columns agree with its payload record. */
export function debugRowMatches(row: DebugRow, record: TimelineEventRecord): boolean {
  return record.payload.kind === "debug" && commonColumnsMatch(row, record) && (row.pinned === 1) === record.payload.event.pinned;
}
