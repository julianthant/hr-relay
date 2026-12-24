import assert from "node:assert/strict";
import { it } from "vitest";
import { projectRunLogs } from "../../../src/dashboard/state/run-log-projection.js";
import { detail, longPage } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

const client = { artifactUrl: (id: string) => `/artifacts/${id}` };
const snapshotOf = (length: number) => ({ detail: detail(), logs: longPage(length), sections: [], unavailableEvidence: [] });

it("copies a step's entries a fixed number of times, however many rows join it", () => {
  const snapshot = snapshotOf(1_000);
  const own = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator);
  assert.ok(own);
  let copied = 0;
  let steps: ReturnType<typeof projectRunLogs>["steps"];
  Object.defineProperty(Array.prototype, Symbol.iterator, { ...own, value(this: unknown[]) {
    copied += this.length;
    return this.values();
  } });
  try {
    ({ steps } = projectRunLogs(snapshot, client));
  } finally { Object.defineProperty(Array.prototype, Symbol.iterator, own); }

  assert.equal(steps.length, 1);
  assert.deepEqual(steps[0].entries.map(entry => entry.kind === "note" && entry.message), Array.from({ length: 1_000 }, (_, index) => `Entry ${index}`));
  assert.ok(copied < 100_000, `${copied} array elements were copied for 1,000 rows`);
});
