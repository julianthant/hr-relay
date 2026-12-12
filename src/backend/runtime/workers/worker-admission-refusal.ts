import type { WorkerPreflightRefusal } from "../../../models/preflight/preflight-contract.js";
import type { RunRecord } from "../../../models/run/record.js";
import { PREFLIGHT_CHECKS } from "../../../models/runtime/runtime-dependencies.js";
import type { Clock } from "../../../rules/time/clock.js";
import { emitOptionalDiagnostic } from "../../logs/debug-events.js";
import { createNoteTimelineWriter, type NoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { deliverSettlementDiagnostic } from "../execution/settlement-diagnostics.js";
import type { WorkerLoopDependencies } from "./worker-loop.js";

type RefusalDiagnostics = Pick<WorkerLoopDependencies, "authority" | "debugEvents" | "log" | "taskNotes" | "workerId">;

function emitTimeoutWarning(notes: Pick<NoteTimelineWriter, "emitRunLog">, run: RunRecord, message: string): void {
  const { runId, workflow, attempt, traceId } = run.envelope;
  notes.emitRunLog({ workflow, address: { runId, attempt, traceId, spanPath: traceId }, level: "warn", message }, run);
}

export function recordWorkerLaunchTimeout(
  { database, clock }: Readonly<{ database: AuthorityDatabase; clock: Clock }>,
  runs: readonly RunRecord[],
  error: Error,
): void {
  const notes = createNoteTimelineWriter({ clock, repository: database.authority.timelineEvents });
  const failures: unknown[] = [];
  for (const run of runs) {
    try { emitTimeoutWarning(notes, run, error.message); }
    catch (publicationError) { failures.push(publicationError); }
  }
  if (failures.length > 0) throw new AggregateError([error, ...failures], error.message, { cause: error });
}

function recordRunTimeout({ authority, log, taskNotes }: RefusalDiagnostics, refusal: WorkerPreflightRefusal): void {
  if (refusal.code !== "PREFLIGHT_TIMEOUT" || refusal.runId === undefined || taskNotes === undefined) return;
  const refusedRunId = refusal.runId;
  deliverSettlementDiagnostic(() => {
    const run = authority.authority.runs.get(refusedRunId);
    if (run?.lifecycle.state !== "queued" || run.pause !== undefined) return;
    const check = PREFLIGHT_CHECKS.some(spec => spec.id === refusal.summary) ? refusal.summary : undefined;
    emitTimeoutWarning(taskNotes, run, `${refusal.code}${check === undefined ? "" : ` (${check})`}. Check Settings › Preflight.`);
  }, log);
}

export function reportWorkerAdmissionRefusal(deps: RefusalDiagnostics, refusal: WorkerPreflightRefusal, correlationId: string, omitted: number) {
  if (omitted === 0) recordRunTimeout(deps, refusal);
  return emitOptionalDiagnostic(() => deps.debugEvents?.emit({ category: "worker", phase: "failed", correlationId,
    area: "worker-admission", code: refusal.code, reason: "operation-refused",
    ...(refusal.summary === undefined ? {} : { message: refusal.summary }), ...(omitted > 0 ? { omitted } : {}) }, { kind: "worker", workerId: deps.workerId }));
}
