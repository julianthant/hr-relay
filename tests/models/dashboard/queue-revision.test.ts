import assert from "node:assert/strict";
import { it } from "vitest";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { advanceQueueRevision } from "../../../src/models/dashboard/queue-revision.js";
import { createClientDayFixtures } from "../../support/helpers/dashboard/client-day-fixtures.js";

const RUN_ID = "3b8f0a1e-2c4d-4e6f-8a9b-0c1d2e3f4a5b";
const { surfaceOf } = createClientDayFixtures("2026-08-03", "d".repeat(64));

const WRITE_TARGET = { writeIntentId: "4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", intentGeneration: 1,
  writeAttemptId: "5d2e3f4a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", bindingProofDigest: "a".repeat(64), occurrenceKeyDigest: "b".repeat(64) };

function checkTargetOf(runVersion: number) {
  return { workerId: "person-lookup-worker-1", lifetimeId: "6e3f4a5b-7c8d-4e9f-8a1b-2c3d4e5f6a7b", expectedVersion: 2,
    installationId: "7f4a5b6c-8d9e-4f0a-9b2c-3d4e5f6a7b8c", profileId: "8a5b6c7d-9e0f-4a1b-8c3d-4e5f6a7b8c9d",
    workflowId: "person-lookup", itemId: "9c8b7a6d-5e4f-43a2-9b8c-7d6e5f4a3b2c", runId: RUN_ID, runVersion, runAttempt: 1,
    traceId: "pl-104233-3b8f", nodeId: "lookup", intentVersion: 3, ...WRITE_TARGET };
}

function parkedCheckRow(revision: number) {
  return QueueSurfaceWireSchema.parse({ ...surfaceOf(RUN_ID, revision, "EID 10873690", "queued"),
    actions: [{ key: "check-parked-write", label: "Check again", intent: "warning", placement: ["review"], kind: "command",
      command: "check-parked-write", expectedVersion: revision, checkTarget: checkTargetOf(revision), writeTarget: WRITE_TARGET,
      confirm: { title: "Read UCPath transaction findings", body: "Submits nothing; the write stays parked.", confirmLabel: "Check again", tone: "neutral" } }] });
}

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

it("moves a parked-write check target's run version with the row", () => {
  const advanced = advanceQueueRevision(parkedCheckRow(3), { rowRevision: 4, updatedAt: "2026-08-03T18:00:05.000Z" });
  assert.deepEqual(advanced, { ...parkedCheckRow(4), updatedAt: "2026-08-03T18:00:05.000Z" });
});

it("refuses a revision that leaves the row invalid", () => {
  assert.throws(() => advanceQueueRevision(controlledRow(3), { rowRevision: 0, updatedAt: "2026-08-03T18:00:05.000Z" }));
});
