import assert from "node:assert/strict";
import { it, vi } from "vitest";

vi.mock("../../../src/models/processing/workbooks/reference-fields.js", () => {
  throw new Error("Timeline ownership must not load CompareReferenceFields");
});

it("resolves a reference review id without loading CompareReferenceFields", async () => {
  const { runTimelineOwnerResolver } = await import("../../../src/rules/runs/run-timeline-owner.js");
  const start = { nodes: [{ id: "start" }] };
  const later = { nodes: [{ id: "paypath-position" }] };
  const resolve = runTimelineOwnerResolver([start, later]);
  assert.deepEqual(resolve("reference-field-review-start"), { kind: "unowned-reference" });
  assert.deepEqual(resolve("reference-field-review-start", true), { kind: "owned", step: start });
  assert.deepEqual(resolve("reference-field-review-paypath-position", true), { kind: "owned", step: later });
  assert.deepEqual(resolve("reference-person-lookup"), { kind: "unowned-reference" });
  assert.deepEqual(resolve("start"), { kind: "owned", step: start });
  assert.deepEqual(resolve("unknown-node"), { kind: "undeclared" });
  assert.deepEqual(resolve(undefined), { kind: "undeclared" });
});
