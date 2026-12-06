import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PredecessorRunRecordSchema } from "../../../../models/run/record.js";
import { createRunTerminalEvidenceResult } from "../../../../models/run/result.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { localDatePart, type Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { flatQueuedRunCancellationInventory } from "../authority-stopped-reads.js";
import { insertNativeCommand, settleNativeCommand } from "../command-record-row.js";
import { runRecordColumns, transitionStoredRun } from "../run-record-row.js";
import { appendPredecessorTimelineEvent } from "../timeline-repository.js";

type CancellationCandidate = ReturnType<typeof flatQueuedRunCancellationInventory>["candidates"][number];

export function cancelQueuedRun(database: DatabaseSync, current: CancellationCandidate, now: string, clock: Clock): void {
  const commandId = randomUUID();
  const lifecycle = { state: "terminal" as const, outcome: "cancelled" as const, endedAt: now,
    errorSummary: "cancelled offline: stale queued run" };
  const request = { commandId, runId: current.envelope.runId, expectedVersion: current.version, lifecycle };
  const command = RunLifecycleCommandRecordSchema.parse({ kind: "run-lifecycle", commandId, operation: "transition", request,
    requestFingerprint: sha256Hex(`hrauto:run-lifecycle-command:v1\0transition\0${canonicalJsonStringify(request)}`),
    fence: { kind: "version", expectedVersion: current.version }, recordedAt: now });
  // The terminal transition drops pause, so the paused-run refusal reads the current record.
  if (Object.hasOwn(current, "pause")) throw new Error("queued-run-cancellation-pause-refused");
  const updated = transitionStoredRun(current, PredecessorRunRecordSchema.parse({ ...current, lifecycle }), now, PredecessorRunRecordSchema);
  const entries = Object.entries(runRecordColumns(updated, PredecessorRunRecordSchema)).filter(([key]) => key !== "id" && key !== "pause_state");
  const changes = Number(database.prepare(`UPDATE runs SET ${entries.map(([key]) => `${key} = ?`).join(",")} WHERE id = ? AND version = ?`)
    .run(...entries.map(([, value]) => value), updated.envelope.runId, current.version).changes);
  if (changes !== 1) throw new Error("run-version-fence-lost");
  insertNativeCommand(database, command);
  const audit = RunLifecycleCommandAuditRecordSchema.parse({ kind: "run-lifecycle", auditId: commandId, request: command,
    result: { kind: "run", runId: current.envelope.runId, appliedVersion: updated.version, terminal: { outcome: "cancelled", endedAt: now } }, completedAt: now });
  database.prepare("INSERT INTO command_audits(id,command_id,code,payload_json,created_at) VALUES(?,?,NULL,?,?)")
    .run(commandId, commandId, canonicalJsonStringify(audit), now);
  settleNativeCommand(database, audit);
  const result = createRunTerminalEvidenceResult(updated, { kind: "lifecycle-evidence", outcome: "cancelled", commandId: command.commandId,
    auditId: audit.auditId, requestFingerprint: command.requestFingerprint, appliedVersion: updated.version });
  database.prepare("INSERT INTO run_results(run_id,workflow,attempt,result_digest,payload_json,created_at) VALUES(?,?,?,?,?,?)")
    .run(result.runId, result.workflowId, result.attempt, result.resultDigest, canonicalJsonStringify(result), result.createdAt);
  appendPredecessorTimelineEvent(database, { schemaVersion: 1, eventId: lifecycleCommandId("timeline-lifecycle", commandId), workflow: updated.envelope.workflow,
    scope: { kind: "run", runId: updated.envelope.runId }, occurredAt: now, recordedAt: now, retentionDate: localDatePart(clock.now()),
    source: { kind: "native" }, payload: { kind: "span", event: { t: "span.ended", kind: "run", outcome: "cancelled",
      pid: process.pid, ts: now, workflow: updated.envelope.workflow, runId: updated.envelope.runId, attempt: updated.envelope.attempt,
      traceId: updated.envelope.traceId, spanPath: updated.envelope.traceId } } });
}
