import { preflightRunnerTimeout } from "../../../../models/preflight/preflight.js";
import { WorkerPoolError } from "../../../runtime/workers/worker-pool.js";

export function supervisorFaultMessage(error: Error, origin?: Readonly<{ workerId: string; pid?: number }>): string | undefined {
  const detail = error instanceof WorkerPoolError ? error.detail : {}, pid = origin?.pid ?? detail.pid;
  const check = preflightRunnerTimeout(error)?.check;
  const parts = [
    ...(origin === undefined ? [] : [`workerId=${origin.workerId}`, ...(pid === undefined ? [] : [`pid=${String(pid)}`]),
      ...(detail.field === undefined ? [] : [`field=${detail.field}`])]),
    ...(check === undefined ? [] : [`check=${check}`]),
  ];
  return parts.length === 0 ? undefined : parts.join(" ");
}
