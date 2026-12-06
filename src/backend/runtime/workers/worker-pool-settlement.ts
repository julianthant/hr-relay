import type { MonotonicDeadlineHandle } from "../scheduling/deadline-scheduler.js";

/** How long a pool stop waits for an exited member's first exit settlement before failing custody. */
export const WORKER_EXIT_SETTLEMENT_TIMEOUT_MS = 60_000;

/** Resolves with the settlement, or rejects with `overdue()` once `ms` passes without it. */
export function settledWithin(settled: Promise<void>, ms: number, after: (ms: number, run: () => void) => MonotonicDeadlineHandle,
  overdue: () => Error): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = after(ms, () => { reject(overdue()); });
    void settled.then(() => { deadline.cancel(); resolve(); });
  });
}
