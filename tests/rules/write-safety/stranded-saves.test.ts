import assert from "node:assert/strict";
import { it } from "vitest";
import { strandedSaves } from "../../../src/rules/write-safety/stranded-saves.js";

const RUN = "10000000-0000-4000-8000-000000000001";
const OTHER = "10000000-0000-4000-8000-000000000002";

it.each(["attempting", "parked", "retryable"] as const)("counts a save left %s when no worker holds its run", status => {
  assert.equal(strandedSaves([{ runId: RUN, status }], new Set()), 1);
  assert.equal(strandedSaves([{ runId: RUN, status }], new Set([OTHER])), 1);
});

it("leaves a save to the worker that still holds its run", () => {
  assert.equal(strandedSaves([{ runId: RUN, status: "attempting" }], new Set([RUN])), 0);
});

it.each(["committed", "observed-present"] as const)("ignores a settled save that is %s", status => {
  assert.equal(strandedSaves([{ runId: RUN, status }], new Set()), 0);
});
