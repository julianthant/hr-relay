import assert from "node:assert/strict";
import { it } from "vitest";
import { createSlowOperationEvents } from "../../../../src/backend/app/composition/storage-compose.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

it("keeps reporting slow storage operations after a debug row fails to write", () => {
  const slow = createSlowOperationEvents("boot", manualClock(new Date("2026-12-09T12:00:00.000Z")));
  const codes: unknown[] = [];
  slow.attach({ emit(input) { codes.push(input.code); if (codes.length === 1) throw new Error("fixture debug row refused"); return undefined; } });
  slow.hook({ name: "open", durationMs: 900 });
  slow.hook({ name: "migrate", durationMs: 800 });
  assert.deepEqual(codes, ["open", "migrate"]);
});
