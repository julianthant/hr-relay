import { randomUUID } from "node:crypto";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { TimelineEventRecordSchema, type TimelineEventRecord } from "../../../../src/models/events/timeline.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { HASH_A, WRITE_INTENT_ATTEMPTING } from "../phase1c-contract-fixtures.js";

export function retainedLogRecords(run: RunRecord, confirmation: TimelineEventRecord) {
  if (confirmation.payload.kind !== "operation-confirmed") throw new Error("missing confirmed operation");
  const { checkpoint, writeAttemptId } = confirmation.payload;
  const { runId, workflow, attempt, traceId } = run.envelope;
  const at = confirmation.recordedAt;
  const owner = { runId, workflow, attempt, traceId };
  const activity = { ...owner, activityId: randomUUID(), operation: "parked-write-check", nodeId: checkpoint.nodeId,
    writeIntentId: WRITE_INTENT_ATTEMPTING.writeIntentId, writeAttemptId, generation: 1, openedAt: at };
  const span = { ...owner, spanPath: traceId, ts: at, pid: process.pid };
  const payloads = [
    { ...activity, kind: "recovery-activity-started" }, { ...activity, kind: "recovery-activity-ended", endedAt: at },
    ...["checkpoint-recorded", "checkpoint-replayed"].map(kind => ({ kind, runId, workflow, attempt, claimGeneration: checkpoint.claimGeneration, checkpoint })),
    { ...owner, kind: "write-parked", nodeId: checkpoint.nodeId, writeIntentId: activity.writeIntentId, generation: 1 },
    { ...owner, kind: "workbook-write-recorded", claimGeneration: 1, libraryId: "fixture", operationId: "fixture", receiptDigest: HASH_A, at },
    { ...owner, kind: "workbook-reference-row-selected", gateId: "fixture", commandId: randomUUID(), referenceDigest: HASH_A,
      checkpointDigest: HASH_A, key: "fixture", sheetId: "fixture", rowId: "fixture", at },
    { kind: "failure-resolution", runId, workflow, failureId: randomUUID(), commandId: randomUUID(), actorId: LOCAL_OPERATOR_ACTOR_ID, action: "resolve", annotationVersion: 2, at },
    ...[
      { ...runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Synthetic replay" }), pid: process.pid },
      { ...span, t: "gate.opened", gate: "fixture" }, { ...span, t: "gate.resolved", gate: "fixture", resolutionKey: "approved", resultHash: HASH_A },
      { ...span, t: "transaction.fenced", node: checkpoint.nodeId, taskId: WRITE_INTENT_ATTEMPTING.taskId },
      { ...span, t: "data.observed", nodeId: checkpoint.nodeId, taskId: WRITE_INTENT_ATTEMPTING.taskId, observedAt: at,
        points: [{ direction: "read", field: "fixture", values: [{ key: "fixture", state: "redacted", classification: "secret", transform: "drop" }] }] },
      { ...span, t: "run.requeued", cause: "recovery", nextAttempt: attempt + 1 },
      { ...span, t: "span.ended", kind: "run", outcome: "done" },
      { ...span, t: "gate.opened", gate: "expired-fixture" },
    ].map(event => ({ kind: "span", event })),
  ];
  return payloads.map((payload, index) => {
    const eventId = payload.kind === "recovery-activity-started" ? activity.activityId : randomUUID();
    const occurredAt = "event" in payload ? payload.event.ts : payload.kind === "checkpoint-recorded" ? checkpoint.writtenAt : at;
    return TimelineEventRecordSchema.parse({ ...confirmation, eventId, occurredAt, cursor: 1000 + index, payload });
  });
}
