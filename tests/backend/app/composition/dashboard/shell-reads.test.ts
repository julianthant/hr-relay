import assert from "node:assert/strict";
import { it } from "vitest";
import { listedWorkflow } from "../../../../../src/backend/app/composition/dashboard/shell-reads.js";

it.each(["development", "staging", "production"] as const)("limits the independent PDF filing list entry on %s", profile => {
  assert.equal(listedWorkflow("onbase-import", profile), profile === "development");
  assert.equal(listedWorkflow("onbase-lookup", profile), true);
  assert.equal(listedWorkflow("emergency-contact", profile), true);
});
