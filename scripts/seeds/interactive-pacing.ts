import type { MonotonicDeadlineScheduler } from "../../src/backend/runtime/scheduling/deadline-scheduler.js";
import type { Clock } from "../../src/rules/time/clock.js";

export const SAMPLE_PACE_MS = Object.freeze({ open: 1_000, signIn: 1_000, read: 1_500, slowRead: 45_000, close: 1_500 });

export type PreviewWait = (ms: number, signal: AbortSignal) => Promise<void>;

function stopReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("The seeded session was stopped.");
}

export function previewWait(clock: Clock, scheduler: MonotonicDeadlineScheduler): PreviewWait {
  return (ms, signal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(stopReason(signal));
      return;
    }
    const onAbort = (): void => {
      handle.cancel();
      reject(stopReason(signal));
    };
    const handle = scheduler.schedule(clock.monotonicMs() + ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
