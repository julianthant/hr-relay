import type { WorkerPreflightRefusal } from "../../../models/preflight/preflight-contract.js";
import { PREFLIGHT_CHECKS } from "../../../models/runtime/runtime-dependencies.js";
import { emitOptionalDiagnostic } from "../../logs/debug-events.js";
import { deliverSettlementDiagnostic } from "../execution/settlement-diagnostics.js";
import type { WorkerLoopDependencies } from "./worker-loop.js";

type RefusalDiagnostics = Pick<WorkerLoopDependencies, "authority" | "debugEvents" | "log" | "taskNotes" | "workerId">;

function recordRunTimeout({ authority, log, taskNotes }: RefusalDiagnostics, refusal: WorkerPreflightRefusal): void {
  if (refusal.code !== "PREFLIGHT_TIMEOUT" || refusal.runId === undefined || taskNotes === undefined) return;
  const refusedRunId = refusal.runId;
  deliverSettlementDiagnostic(() => {
    const run = authority.authority.runs.get(refusedRunId);
    if (run?.lifecycle.state !== "queued" || run.pause !== undefined) return;
    const { runId, workflow, attempt, traceId } = run.envelope;
    const check = PREFLIGHT_CHECKS.some(spec => spec.id === refusal.summary) ? refusal.summary : undefined;
    taskNotes.emitRunLog({ workflow, address: { runId, attempt, traceId, spanPath: traceId }, level: "warn",
      message: `${refusal.code}${check === undefined ? "" : ` (${check})`}. Check Settings › Preflight.`,
    }, run);
  }, log);
}

export function reportWorkerAdmissionRefusal(deps: RefusalDiagnostics, refusal: WorkerPreflightRefusal, correlationId: string, omitted: number) {
  if (omitted === 0) recordRunTimeout(deps, refusal);
  return emitOptionalDiagnostic(() => deps.debugEvents?.emit({ category: "worker", phase: "failed", correlationId,
    area: "worker-admission", code: refusal.code, reason: "operation-refused",
    ...(refusal.summary === undefined ? {} : { message: refusal.summary }), ...(omitted > 0 ? { omitted } : {}) }, { kind: "worker", workerId: deps.workerId }));
}
