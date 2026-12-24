import assert from "node:assert/strict";
import { it } from "vitest";
import { projectRunLogs } from "../../../src/dashboard/state/run-log-projection.js";
import { detail, longPage } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

const client = { artifactUrl: (id: string) => `/artifacts/${id}` };

function projectCounted(length: number) {
  const snapshot = { detail: detail(), logs: longPage(length), sections: [], unavailableEvidence: [] };
  const own = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator);
  assert.ok(own);
  let copied = 0;
  Object.defineProperty(Array.prototype, Symbol.iterator, { ...own, value(this: unknown[]) {
    copied += this.length;
    return this.values();
  } });
  try {
    const { steps } = projectRunLogs(snapshot, client);
    return { steps, copied };
  } finally {
    Object.defineProperty(Array.prototype, Symbol.iterator, own);
  }
}

it("copies a step's entries a fixed number of times, however many rows join it", () => {
  const half = projectCounted(500), whole = projectCounted(1_000);

  assert.equal(whole.steps.length, 1);
  assert.deepEqual(whole.steps[0].entries.map(entry => entry.kind === "note" && entry.message), Array.from({ length: 1_000 }, (_, index) => `Entry ${index}`));
  assert.ok(whole.copied <= 2 * half.copied, `${half.copied} array elements were copied for 500 rows and ${whole.copied} for 1,000`);
});
