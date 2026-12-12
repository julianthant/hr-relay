import type { Clock } from "../../../rules/time/clock.js";
import type {
  MonotonicDeadlineHandle,
  MonotonicDeadlineScheduler,
} from "./deadline-scheduler.js";

export function createTimeoutDeadlineScheduler(clock: Clock): MonotonicDeadlineScheduler {
  return Object.freeze({
    schedule(deadlineMonotonicMs: number, onDeadline: () => void): MonotonicDeadlineHandle {
      const remaining = deadlineMonotonicMs - clock.monotonicMs();
      if (!Number.isFinite(remaining) || remaining > 2_147_483_647) {
        throw new RangeError(`Unsupported monotonic timer delay: ${String(remaining)} ms`);
      }
      const delayMs = Math.max(0, Math.ceil(remaining));
      const handle = setTimeout(onDeadline, delayMs);
      return Object.freeze({
        cancel: (): void => {
          clearTimeout(handle);
        },
      });
    },
  });
}
