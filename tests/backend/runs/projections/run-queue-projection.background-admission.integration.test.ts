import assert from "node:assert/strict";
import { it } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import type { DashboardBackgroundReadResult } from "../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { FingerprintSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { declareProjectionWorker, makeWorld, queuedEventOf } from "../../../support/helpers/backend/dashboard-harness.js";

it("folds the timeline while discarding overtaken worker facts and publishes on a current retry", async () => {
  const world = await makeWorld();
  try {
    const { projection, timeline, clock, changes } = world;
    const { runId, workflow, traceId, attempt, ts } = queuedEventOf(world, { seed: 1 });
    createTimelineEmitter({ repository: timeline, clock }).emit({
      t: "data.observed", observedAt: ts, workflow, runId, traceId, attempt, ts,
      spanPath: `${traceId}/searching#1.1`, nodeId: "searching", taskId: "ucpath/search-person-org",
      points: [{ direction: "read", field: "selection", values: [
        { key: "selection.status", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "resolved" },
      ] }],
    });
    const through = timeline.highWaterMark();
    const records = [...timeline.page({ after: projection.logPosition(), through })];
    const workers = { fingerprint: projection.descriptorSetHash(), next: null, slotWorkflows: [], batchVersions: [], heldDuoLeases: [] };
    const page = Promise.withResolvers<DashboardBackgroundReadResult>();
    const baseline = projection.cursor();
    const position = projection.position();
    changes.length = 0;

    let readUnchanged = true;
    const poll = projection.pollBackground(() => page.promise, clock.nowMs(), () => ({ readUnchanged, startupUnchanged: false }));
    declareProjectionWorker(world.authority, "person-lookup-worker-1", 1);
    readUnchanged = false;
    page.resolve({ through, cursor: through, records, workers });

    assert.equal(await poll, undefined);
    assert.deepEqual(changes, [{ kind: "runs", runIds: [runId], position }]);
    assert.equal(projection.cursor(), baseline);
    assert.equal(projection.logPosition(), through);
    assert.deepEqual(projection.runLogSnapshot(runId).entries.map(({ event }) => event.t), ["data.observed"]);

    assert.equal(await projection.pollBackground(async ({ after }) => {
      assert.equal(after, through);
      return { through, cursor: through, records: [], workers: {
        ...workers, fingerprint: FingerprintSchema.parse("b".repeat(64)), slotWorkflows: [WorkflowIdSchema.parse(workflow)],
      } };
    }, clock.nowMs(), () => ({ readUnchanged: true, startupUnchanged: false })), Infinity);
    assert.notEqual(projection.cursor(), baseline);
    assert.deepEqual(changes.slice(1), [{ kind: "snapshot", cursor: projection.cursor(), position }]);
    assert.deepEqual(projection.runLogSnapshot(runId).entries.map(({ event }) => event.t), ["data.observed"]);
  } finally {
    await world.dispose();
  }
});
