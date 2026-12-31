import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { claimRunOf, DAY, taskEventsOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const { world, queuedEventOf, cleanup } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

it("serves the same revised Queue row through day, detail, and stream reads", async () => {
  const descriptors = { resolve: () => personLookupDescriptor };
  const w = await world({ descriptors });
  const runId = uuidOf(1);
  queuedEventOf(w, { seed: 1 });
  claimRunOf(w, 1);
  w.projection.buildDashboardDayWire(DAY);
  w.changes.splice(0);

  taskEventsOf(w, 1, "searching");

  const dayRow = w.projection.buildDashboardDayWire(DAY).queueSurfaces.find(row => row.runId === runId);
  assert.ok(dayRow);
  assert.equal(dayRow.pipeline.find(step => step.id === "searching")?.state, "active");
  const patch = w.changes.find(change => change.kind === "patch");
  assert.ok(patch?.patch.operation === "replace-queue-surface");
  assert.deepEqual(patch.patch.replacement, dayRow);
  assert.deepEqual(w.projection.queueSurface(runId), dayRow);

  const detail = buildRunDetail({ runReader: w.runReader, stateRoot: w.stateRoot, timeline: w.timeline,
    projection: w.projection, authority: w.authority, descriptors }, runId);
  assert.deepEqual(detail.header, { runId, workflowId: dayRow.workflowId, traceId: dayRow.traceId, actorId: dayRow.actorId,
    title: dayRow.title, status: dayRow.status, claimed: true, attempt: dayRow.attempt });
  assert.equal(detail.rowRevision, dayRow.rowRevision);
});
