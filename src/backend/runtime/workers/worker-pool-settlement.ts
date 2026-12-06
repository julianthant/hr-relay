import type { MonotonicDeadlineHandle } from "../scheduling/deadline-scheduler.js";
import type { WorkerExitFact, WorkerProcessPort } from "./worker-pool.js";

export type ExitSettlement = Readonly<{ fact: WorkerExitFact }> & Readonly<
  | { state: "pending" | "settled" }
  | { state: "failed"; cause: unknown }
>;

export async function settleWorkerExit(fact: WorkerExitFact, port: Pick<WorkerProcessPort, "reconcileExit">,
  settleRuns: () => void | Promise<void>): Promise<ExitSettlement> {
  const failures: unknown[] = [];
  try { if (port.reconcileExit !== undefined) await port.reconcileExit(fact); } catch (error) { failures.push(error); }
  // Log reconciliation can fail after the OS exit. The run authority still owns cancellation and recovery.
  try { await settleRuns(); } catch (error) { failures.push(error); }
  if (failures.length === 0) return { fact, state: "settled" };
  return { fact, state: "failed", cause: failures.length === 1 ? failures[0] : new AggregateError(failures, "worker exit settlement failed") };
}

/** How long a pool stop waits for an exited member's first exit settlement before failing custody. */
export const WORKER_EXIT_SETTLEMENT_TIMEOUT_MS = 60_000;

/** Resolves with the settlement, or rejects with `overdue()` once `ms` passes without it. */
export async function settledWithin<Result>(settled: Promise<Result>, ms: number, after: (ms: number, run: () => void) => MonotonicDeadlineHandle,
  overdue: () => Error): Promise<Result> {
  const expired = Promise.withResolvers<never>();
  const deadline = after(ms, () => { expired.reject(overdue()); });
  try { return await Promise.race([settled, expired.promise]); }
  finally { deadline.cancel(); }
}
