import assert from "node:assert/strict";
import { it, vi } from "vitest";

const sourceReaderLoaded = vi.hoisted(() => vi.fn());
vi.mock("../../../../../src/backend/runs/start/rerun-value-source.js", async importOriginal => {
  sourceReaderLoaded();
  return importOriginal();
});

it("loads the rerun source reader only with live data composition, outside archived Context queries", async () => {
  await import("../../../../../src/backend/runs/queries/data.js");
  assert.equal(sourceReaderLoaded.mock.calls.length, 0);
  await import("../../../../../src/backend/app/composition/dashboard/data.js");
  assert.equal(sourceReaderLoaded.mock.calls.length, 1);
});
