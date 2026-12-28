import { PARKED_START_FAILURE } from "./worker-process-start.js";
import { randomUUID } from "node:crypto";
import { emitFaultWithCauses } from "../../../logs/debug-events.js";
import { WorkerIdSchema } from "../../../../rules/identity/ids.js";
import { RunWorkerStartupError } from "../../../runs/commands/run-worker-capacity.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";
import { preflightRunnerTimeout } from "../../../../models/preflight/preflight.js";
import { WorkerPoolError, WorkerSetupRefusedError } from "../../../runtime/workers/worker-pool.js";

export function supervisorFaultMessage(error: Error, origin?: Readonly<{ workerId: string; pid?: number }>): string | undefined {
  if (error instanceof RunWorkerStartupError && error.failure.message === PARKED_START_FAILURE) return PARKED_START_FAILURE;
  const detail = error instanceof WorkerPoolError ? error.detail : {}, pid = origin?.pid ?? detail.pid;
  const check = preflightRunnerTimeout(error)?.check;
  const parts = [
    ...(origin === undefined ? [] : [`workerId=${origin.workerId}`, ...(pid === undefined ? [] : [`pid=${String(pid)}`]),
      ...(detail.field === undefined ? [] : [`field=${detail.field}`])]),
    ...(check === undefined ? [] : [`check=${check}`]),
  ];
  return parts.length === 0 ? undefined : parts.join(" ");
}

export function supervisorReporter(debugEvents: Parameters<typeof emitFaultWithCauses>[0], faultSink: Parameters<typeof emitFaultWithCauses>[1]) {
  return (error: Error, origin?: Readonly<{ workerId: string; pid?: number }>): void => {
    if (error instanceof RunWorkerStartupError && error.cause instanceof WorkerSetupRefusedError && error.failure.message !== PARKED_START_FAILURE) return;
    if (error instanceof WorkerSetupRefusedError) {
      const event = { category: "worker", area: "supervisor", phase: "failed", correlationId: randomUUID(),
        code: error.code, message: error.message, reason: "setup-refused" };
      void debugEvents.emit(event, origin === undefined ? undefined : { kind: "worker", workerId: WorkerIdSchema.parse(origin.workerId) });
      faultSink?.(JSON.stringify(event));
      return;
    }
    const message = supervisorFaultMessage(error, origin);
    emitFaultWithCauses(debugEvents, faultSink, error, { category: "worker", area: "supervisor", code: "WORKER_SUPERVISOR_FAILED",
      reason: error instanceof RuntimeCustodyUncertainError ? "custody-unproved" : "supervisor-failed", ...(message === undefined ? {} : { message }) });
  };
}
