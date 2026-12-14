import assert from "node:assert/strict";
import { describe,it } from "vitest";

import {
bulkClosingAssurance,
bulkResultCounts,
} from "../../../../src/dashboard/app/commands/bulk-dispatch.js";
import { BulkRunCommandResponseSchema } from "../../../../src/rules/commands/commands.js";

const uuid = (n: number) => `1a000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const applied = { outcome: "applied", replayed: false, detail: "cancelled" };
const conflict = { outcome: "conflict", currentVersion: 4, detail: "the row changed" };
const refused = { outcome: "refused", code: "invalid-state", detail: "already ended" };
const errored = { outcome: "errored", detail: "threw" };

function vectorOf(...results: readonly Record<string, unknown>[]) {
  const response = BulkRunCommandResponseSchema.parse({ state: "vector", bulkCommandId: uuid(1), type: "cancel", requestedCount: results.length,
    results: results.map((result, index) => ({ ...result, runId: uuid(10 + index), commandId: uuid(20 + index) })) });
  if (response.state !== "vector") throw new Error("fixture must be a bulk vector");
  return response;
}

describe("the complete bulk result vector", () => {
  it("keeps every outcome bucket, including zeros, and distinguishes a clean pass", () => {
    const response = BulkRunCommandResponseSchema.parse({
      state: "vector",
      bulkCommandId: "1a000000-0000-4000-8000-000000000001",
      type: "retry",
      requestedCount: 2,
      results: [
        {
          outcome: "applied",
          runId: "1a000000-0000-4000-8000-000000000002",
          commandId: "1a000000-0000-4000-8000-000000000003",
          replayed: false,
          detail: "queued again",
        },
        {
          outcome: "applied",
          runId: "1a000000-0000-4000-8000-000000000004",
          commandId: "1a000000-0000-4000-8000-000000000005",
          replayed: false,
          detail: "queued again",
        },
      ],
    });
    if (response.state !== "vector") throw new Error("fixture must be a bulk vector");
    assert.deepEqual(bulkResultCounts(response), { applied: 2, conflict: 0, refused: 0, errored: 0 });
    assert.equal(bulkClosingAssurance(response), "clean");
  });

  it("requires review for every partial vector, including an unattempted remainder", () => {
    const response = BulkRunCommandResponseSchema.parse({
      state: "vector",
      bulkCommandId: "1a000000-0000-4000-8000-000000000006",
      type: "cancel",
      requestedCount: 3,
      results: [{
        outcome: "conflict",
        runId: "1a000000-0000-4000-8000-000000000007",
        commandId: "1a000000-0000-4000-8000-000000000008",
        currentVersion: 4,
        detail: "the row changed",
      }],
    });
    if (response.state !== "vector") throw new Error("fixture must be a bulk vector");
    assert.equal(bulkClosingAssurance(response), "needs-review");
  });

  it("counts each refusal arm in its own bucket beside the empty ones", () => {
    const counts = { applied: 0, conflict: 0, refused: 0, errored: 0 };
    assert.deepEqual(bulkResultCounts(vectorOf(conflict)), { ...counts, conflict: 1 });
    assert.deepEqual(bulkResultCounts(vectorOf(refused)), { ...counts, refused: 1 });
    assert.deepEqual(bulkResultCounts(vectorOf(errored)), { ...counts, errored: 1 });
    assert.deepEqual(bulkResultCounts(vectorOf(applied, refused, errored)), { applied: 1, conflict: 0, refused: 1, errored: 1 });
  });

  it("takes its one closing assurance from the results alone", () => {
    assert.equal(bulkClosingAssurance(vectorOf(applied)), "clean");
    for (const unsettled of [conflict, refused, errored]) {
      assert.equal(bulkClosingAssurance(vectorOf(unsettled)), "needs-review");
      assert.equal(bulkClosingAssurance(vectorOf(applied, unsettled)), "needs-review");
    }
  });
});
