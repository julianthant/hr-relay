import assert from "node:assert/strict";
import { it } from "vitest";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { advanceQueueRevision } from "../../../src/models/dashboard/queue-revision.js";
import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";

const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";
const { surfaceOf } = createClientDayFixtures("2026-08-03", "d".repeat(64));

function controlledRow(revision: number) {
  return QueueSurfaceWireSchema.parse({ ...surfaceOf(RUN_ID, revision, "EID 10873690", "queued"),
    pauseControl: { state: "running", expectedVersion: revision, command: "pause" },
    actions: [
      { key: "cancel", label: "Cancel", intent: "destructive", placement: ["footer"], kind: "command", command: "cancel", expectedVersion: revision },
      { key: "rerun", label: "Run again", intent: "neutral", placement: ["menu"], kind: "navigation", navigate: { kind: "rerun", expectedVersion: revision } },
      { key: "open", label: "Open", intent: "neutral", placement: ["menu"], kind: "navigation", navigate: { kind: "panel" } },
    ] });
}

it("moves every version the row repeats and nothing else", () => {
  const advanced = advanceQueueRevision(controlledRow(3), { rowRevision: 4, updatedAt: "2026-08-03T18:00:05.000Z" });
  assert.deepEqual(advanced, { ...controlledRow(4), updatedAt: "2026-08-03T18:00:05.000Z" });
});

it("refuses a revision that leaves the row invalid", () => {
  assert.throws(() => advanceQueueRevision(controlledRow(3), { rowRevision: 0, updatedAt: "2026-08-03T18:00:05.000Z" }));
});
