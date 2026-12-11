import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { it, vi } from "vitest";
import { inspectDoctorOffThread } from "../../../../src/backend/storage/sqlite/storage-doctor-worker.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

it("inspects storage readiness in a worker with a 24 MiB young generation", async () => {
  const fixture = await openBoundDatabaseFixture("storage-doctor-worker-heap");
  const ref = vi.spyOn(Worker.prototype, "ref");
  try {
    const report = await inspectDoctorOffThread({ path: fixture.path, busyTimeoutMs: 250 });
    assert.equal(report.kind, "result");
    assert.equal(report.evidence.authority.state, "healthy");
    const [worker] = ref.mock.contexts;
    assert.ok(worker instanceof Worker);
    assert.equal(worker.resourceLimits?.maxYoungGenerationSizeMb, 24);
  } finally {
    const workers = ref.mock.contexts.filter((worker): worker is Worker => worker instanceof Worker);
    ref.mockRestore();
    try { await Promise.all(workers.map(worker => worker.terminate())); }
    finally { await fixture.close(); }
  }
});
