import assert from "node:assert/strict";
import { it } from "vitest";
import { listedWorkflow } from "../../../../../src/backend/app/composition/dashboard/shell-reads.js";

import { DESCRIPTORS } from "../../../../../src/backend/app/registries/workflow-registry.js";

function descriptor(id: string) {
  const workflow = DESCRIPTORS.find(entry => entry.id === id);
  assert.ok(workflow);
  return workflow;
}

it.each(["development", "staging", "production"] as const)("limits the independent PDF filing list entry on %s", profile => {
  assert.equal(listedWorkflow(descriptor("work-study"), profile), profile === "development");
  assert.equal(listedWorkflow(descriptor("onbase-import"), profile), profile === "development");
  assert.equal(listedWorkflow(descriptor("onbase-lookup"), profile), true);
  assert.equal(listedWorkflow(descriptor("emergency-contact"), profile), true);
});
