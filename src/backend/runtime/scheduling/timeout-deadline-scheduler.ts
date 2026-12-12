import type { Clock } from "../../../rules/time/clock.js";
import type {
  MonotonicDeadlineHandle,
  MonotonicDeadlineScheduler,
} from "./deadline-scheduler.js";

const MAX_DELAY_MS = 2_147_483_647;

export function createTimeoutDeadlineScheduler(clock: Clock): MonotonicDeadlineScheduler {
  return Object.freeze({
    schedule(deadlineMonotonicMs: number, onDeadline: () => void): MonotonicDeadlineHandle {
      let handle: ReturnType<typeof setTimeout>;
      function arm(): void {
        const remaining = deadlineMonotonicMs - clock.monotonicMs();
        if (!Number.isFinite(remaining)) {
          throw new RangeError(`Unsupported monotonic timer delay: ${String(remaining)} ms`);
        }
        const delayMs = Math.min(MAX_DELAY_MS, Math.max(0, Math.ceil(remaining)));
        handle = setTimeout(() => {
          if (remaining > MAX_DELAY_MS && clock.monotonicMs() < deadlineMonotonicMs) arm();
          else onDeadline();
        }, delayMs);
      }
      arm();
      return Object.freeze({
        cancel: (): void => {
          clearTimeout(handle);
        },
      });
    },
  });
}
