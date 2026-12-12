import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { createTimeoutDeadlineScheduler } from "../../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

afterEach(() => { vi.useRealTimers(); });

it("rounds the remaining fraction up and keeps cancellation effective", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const clock = manualClock(new Date(0), 0.25);
  const scheduler = createTimeoutDeadlineScheduler(clock);
  const fired: string[] = [];
  scheduler.schedule(2, () => fired.push("due"));
  scheduler.schedule(2, () => fired.push("cancelled")).cancel();
  vi.advanceTimersByTime(1);
  assert.deepEqual(fired, []);
  vi.advanceTimersByTime(1);
  assert.deepEqual(fired, ["due"]);
});

it.each([2_147_483_648, Number.NaN, Infinity, -Infinity])("refuses an unsupported deadline of %s", deadline => {
  const scheduler = createTimeoutDeadlineScheduler(manualClock(new Date(0)));
  assert.throws(() => scheduler.schedule(deadline, () => {}), RangeError);
});
