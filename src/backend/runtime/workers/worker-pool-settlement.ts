import type { LogWriter } from "../../storage/events/log-writer.js";
import type { MonotonicDeadlineHandle } from "../scheduling/deadline-scheduler.js";
import type { WorkerExitFact, WorkerProcessPort } from "./worker-pool.js";

export type ExitSettlement = Readonly<{ fact: WorkerExitFact }> & Readonly<
  | { state: "pending" | "settled" }
  | { state: "failed"; cause: unknown }
>;

export class WorkerExitLogUnreconciledError extends Error {
  constructor(cause: unknown) { super("worker-exit-log-unreconciled", { cause }); this.name = "WorkerExitLogUnreconciledError"; }
}

export function reconcileWorkerLog(writer: Pick<LogWriter, "reconcile" | "reportFault"> | undefined, drained: boolean, exit: WorkerExitFact) {
  if (writer === undefined || (drained && !exit.forced && exit.code === 0 && exit.signal === null)) return undefined;
  return writer.reconcile().catch((error: unknown) => {
    writer.reportFault(error);
    throw error;
  });
}

export async function reconcileExitEffects(browsersClosed: Promise<void> | undefined, logReconciled: Promise<void> | undefined, closeJob?: () => void): Promise<void> {
  const [closed, logged, job] = await Promise.allSettled([browsersClosed, logReconciled, closeJob && Promise.resolve().then(closeJob)]);
  if (job.status === "rejected") {
    const failures = [job, closed, logged].filter(result => result.status === "rejected");
    throw new AggregateError(failures.map((result): unknown => result.reason), "worker-job-cleanup-failed");
  }
  if (closed.status === "rejected") { const failure: unknown = closed.reason; throw failure; }
  if (logged.status === "rejected") throw new WorkerExitLogUnreconciledError(logged.reason);
}

export async function settleWorkerExit(fact: WorkerExitFact, port: Pick<WorkerProcessPort, "reconcileExit">,
  settleRuns: () => void | Promise<void>): Promise<ExitSettlement> {
  const failures: unknown[] = [];
  try { if (port.reconcileExit !== undefined) await port.reconcileExit(fact); } catch (error) { failures.push(error); }
  if (!failures.some(error => !(error instanceof WorkerExitLogUnreconciledError))) {
    try { await settleRuns(); } catch (error) { failures.push(error); }
  }
  if (failures.length === 0) return { fact, state: "settled" };
  return { fact, state: "failed", cause: failures.length === 1 ? failures[0] : new AggregateError(failures, "worker exit settlement failed") };
}

export const WORKER_EXIT_SETTLEMENT_TIMEOUT_MS = 60_000;

export async function settledWithin<Result>(settled: Promise<Result>, ms: number, after: (ms: number, run: () => void) => MonotonicDeadlineHandle,
  overdue: () => Error): Promise<Result> {
  const expired = Promise.withResolvers<never>();
  const deadline = after(ms, () => { expired.reject(overdue()); });
  try { return await Promise.race([settled, expired.promise]); }
  finally { deadline.cancel(); }
}
