import assert from "node:assert/strict";
import { it } from "vitest";
import { fixtureChildItemId } from "./descriptor-fixtures.js";
import { UUID_1, UUID_4 } from "./phase1c-contract-fixtures.js";

it("derives child item ids from notes across reordered children and changed run ids", () => {
  const original = [
    { note: "alpha", runId: UUID_1 },
    { note: "beta", runId: UUID_1 },
  ].map(fixtureChildItemId);
  const reordered = [
    { note: "beta", runId: UUID_4 },
    { note: "alpha", runId: UUID_4 },
  ].map(fixtureChildItemId);

  assert.notEqual(original[0], original[1]);
  assert.deepEqual(reordered, [original[1], original[0]]);
});
