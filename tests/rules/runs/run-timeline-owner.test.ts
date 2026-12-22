import assert from "node:assert/strict";
import { it, vi } from "vitest";

vi.mock("../../../src/models/processing/workbooks/reference-fields.js", () => {
  throw new Error("Timeline ownership must not load CompareReferenceFields");
});

it.each([
  {
    shape: "nodes",
    start: { nodes: [{ id: "start" }] },
    later: { nodes: [{ id: "paypath-position" }, { id: "reference-fields-crm-source" }] },
  },
  {
    shape: "members",
    start: { members: [{ nodeId: "start" }] },
    later: { members: [{ nodeId: "paypath-position", additionalNodeIds: ["reference-fields-crm-source"] }] },
  },
] as const)("resolves a reference review id without loading CompareReferenceFields from $shape", async ({ start, later }) => {
  const { runTimelineOwnerResolver } = await import("../../../src/rules/runs/run-timeline-owner.js");
  const resolve = runTimelineOwnerResolver([start, later]);
  assert.deepEqual(resolve("reference-field-review-start"), { kind: "unowned-reference" });
  assert.deepEqual(resolve("reference-field-review-start", true), { kind: "owned", step: start });
  assert.deepEqual(resolve("reference-field-review-paypath-position", true), { kind: "owned", step: later });
  assert.deepEqual(resolve("reference-person-lookup"), { kind: "unowned-reference" });
  assert.deepEqual(resolve("start"), { kind: "owned", step: start });
  assert.deepEqual(resolve("reference-fields-crm-source"), { kind: "owned", step: later });
  assert.deepEqual(resolve("unknown-node"), { kind: "undeclared" });
  assert.deepEqual(resolve(undefined), { kind: "undeclared" });
});
