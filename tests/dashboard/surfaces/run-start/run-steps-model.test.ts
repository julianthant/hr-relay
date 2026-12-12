import assert from "node:assert/strict";
import { it } from "vitest";
import { preselectionBadge, rowIncluded, sourceBadge, startRowsOf } from "../../../../src/dashboard/surfaces/run-start/run-steps-model.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";

it("shows where an interrupted run stopped while keeping reuse tied to retained steps", () => {
  const keys = ["read", "verify", "finish"];
  const rows = startRowsOf({ steps: keys.map(key => ({
    key, label: key, includedByDefault: true, control: { state: "required", reason: "Required" },
  })) });
  const snapshot = RerunValuesSnapshotSchema.parse({
    source: { runId: "10000000-0000-4000-8000-000000000001", version: 3, workflow: "rerun-proof",
      descriptorVersion: 1, contractFingerprint: "a".repeat(64), outcome: "interrupted", dryRun: false, priority: "interactive" },
    sourceInput: { state: "available", value: {} },
    steps: [
      { key: "read", state: "completed", nodes: [{ nodeId: "read", state: "completed", reason: "checkpoint" }] },
      { key: "verify", state: "unfinished", nodes: [{ nodeId: "verify", state: "unfinished", reason: "incomplete-execution" }] },
      { key: "finish", state: "unfinished", nodes: [{ nodeId: "finish", state: "unfinished", reason: "not-recorded" }] },
    ],
    retainedSteps: [{ key: "read", repeatable: true }],
    values: [], transactions: [],
  });
  assert.deepEqual(rows.map(row => sourceBadge(row, snapshot)), ["completed", "interrupted", "not-started"]);
  assert.deepEqual(rows.map(row => rowIncluded(row, ["verify", "finish"], [], snapshot)), [false, true, true]);
  const observedOnly = RerunValuesSnapshotSchema.parse({ ...snapshot, retainedSteps: [],
    steps: [{ key: "read", state: "completed", nodes: [{ nodeId: "read", state: "completed", reason: "completed-execution" }] },
      ...snapshot.steps.slice(1)] });
  assert.deepEqual(rows.map(row => sourceBadge(row, observedOnly)), ["completed", "interrupted", "not-started"]);
  assert.deepEqual(rows.map(row => preselectionBadge(row, observedOnly)), ["not-started", "not-started", "not-started"]);
  assert.deepEqual(rows.map(row => rowIncluded(row, keys, [], observedOnly)), [true, true, true]);
});
