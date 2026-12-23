import assert from "node:assert/strict";
import { it } from "vitest";
import { createSlowOperationEvents } from "../../../../src/backend/app/composition/storage-compose.js";
import { mirrorDebugEvent } from "../../../../src/backend/storage/events/local-debug-log.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";

it("keeps reporting slow storage operations after a debug row fails to write", () => {
  const slow = createSlowOperationEvents("boot", manualClock(new Date("2026-12-09T12:00:00.000Z")));
  const codes: unknown[] = [];
  slow.attach({ emit(input) { codes.push(input.code); if (codes.length === 1) throw new Error("fixture debug row refused"); return undefined; } });
  slow.hook({ name: "open", durationMs: 900 });
  slow.hook({ name: "migrate", durationMs: 800 });
  assert.deepEqual(codes, ["open", "migrate"]);
});

it("includes the slow transaction outcome and duration in the existing boot log line", () => {
  const now = new Date("2026-12-09T12:00:00.000Z");
  const slow = createSlowOperationEvents("boot", manualClock(now));
  const lines: string[] = [];
  slow.attach({ emit(event) {
    mirrorDebugEvent({ recordedAt: IsoInstantSchema.parse(now.toISOString()),
      scope: { kind: "transport", connectionId: "database-unavailable" },
      event: { ...event, build: "test", pid: PositiveIntSchema.parse(process.pid), pinned: false } },
    { development: true, writeStderr: line => { lines.push(line); } });
  } });
  const failed = { name: "authority-transaction", durationMs: 71, phase: "failed" } as const;
  slow.hook(failed);
  slow.hook({ name: "authority-transaction", durationMs: 85 });
  assert.equal(lines.length, 2);
  const events = lines.map(line => JSON.parse(line) as { code: string; phase: string; durationMs: number });
  assert.deepEqual(events.map(({ code, phase, durationMs }) => ({ code, phase, durationMs })), [
    { code: "authority-transaction", phase: "failed", durationMs: 71 },
    { code: "authority-transaction", phase: "settled", durationMs: 85 },
  ]);
});
