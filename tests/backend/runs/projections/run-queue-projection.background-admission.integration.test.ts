import assert from "node:assert/strict";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { it } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import type { DashboardBackgroundReadResult } from "../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { FingerprintSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { declareProjectionWorker, makeWorld, queuedEventOf, runRecordOf, traceOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";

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

it("stops an overtaken Logs replay after one turn of events waiting for a root", async () => {
  const world = await makeWorld();
  try {
    const { clock, timeline, projection } = world;
    const { runId, workflow, traceId, attempt, ts } = queuedEventOf(world, { seed: 1 });
    const root = timeline.highWaterMark();
    const writer = createTimelineEmitter({ repository: timeline, clock });
    for (let index = 0; index < 33; index++) {
      writer.emit({ t: "gate.opened", workflow, runId, traceId, attempt, spanPath: traceId, gate: `review-${index}`, ts });
    }
    const through = timeline.highWaterMark();
    const workers = { fingerprint: projection.descriptorSetHash(), next: null, slotWorkflows: [], batchVersions: [], heldDuoLeases: [] };
    projection.backgroundReadFailed(new Error("lost reader"));
    const pages: number[] = [];
    const poll = projection.pollBackground(async ({ after, limit }) => {
      const records = [...timeline.page({ after: Math.max(after, root), through, limit })];
      pages.push(records.length);
      return { records, through, cursor: records.at(-1)?.cursor ?? through, workers };
    }, clock.nowMs());
    const replacement = yieldTurn().then(() => projection.rebuildFromTimeline());
    const results = await Promise.allSettled([poll, replacement]);
    assert.deepEqual(pages, [32, 1]);
    assert.deepEqual(results, [{ status: "fulfilled", value: undefined }, { status: "fulfilled", value: undefined }]);
    assert.equal(projection.logHealth().state, "live");
    assert.equal(projection.runFold(runId)?.openGates.length, 33);
  } finally {
    await world.dispose();
  }
});

async function rebuildInPages({ projection, clock, timeline }: DashboardWorld) {
  projection.backgroundReadFailed(new Error("lost reader"));
  const through = timeline.highWaterMark();
  const workers = { fingerprint: projection.descriptorSetHash(), next: null, slotWorkflows: [], batchVersions: [], heldDuoLeases: [] };
  await projection.pollBackground(async ({ after, spanTypes }) => {
    const records = [...timeline.page({ after, through, spanTypes, limit: 2 })];
    return { records, through, cursor: records.at(-1)?.cursor ?? through, workers };
  }, clock.nowMs());
}

it("keeps live task, gate, child and unrelated Logs state across a clock reversal in both rebuilds", async () => {
  const world = await makeWorld();
  try {
    const { projection, clock, writer } = world;
    const { runId, workflow, traceId, attempt, ts } = queuedEventOf(world, { seed: 1 });
    const other = queuedEventOf(world, { seed: 2 });
    const gate = { workflow, runId, traceId, attempt, spanPath: traceId, gate: "review" };
    const task = { workflow, runId, traceId, attempt, kind: "task", spanPath: `${traceId}/searching#1` };
    writer.emit({ ...gate, t: "gate.opened", ts });
    clock.setWall(new Date(clock.nowMs() - 1000));
    const started = clock.now().toISOString();
    writer.emit({ ...task, t: "span.started", parentSpanPath: traceId, name: "searching", ts: started });
    clock.setWall(new Date(clock.nowMs() - 1000));
    const earlier = clock.now().toISOString();
    writer.emit({ ...task, t: "span.ended", outcome: "done", ts: earlier });
    writer.emit({ ...gate, t: "gate.resolved", resolutionKey: "approved", resultHash: "b".repeat(64), ts: earlier });
    const child = queuedEventOf(world, { seed: 3, parentSeed: 1 });
    writer.emit({ t: "transaction.fenced", workflow, runId: other.runId, traceId: other.traceId, attempt, ts: earlier,
      spanPath: `${other.traceId}/searching/commit`, node: "searching", taskId: "ucpath/create-termination" });

    const live = projection.runFold(runId);
    assert.ok(live);
    assert.deepEqual(live.openGates, []);
    assert.deepEqual(live.resolvedGates.map(row => row.gate), ["review"]);
    assert.deepEqual(live.memberRunIds, [child.runId]);
    assert.deepEqual(live.taskSpans.map(row => [row.startedAt, row.endedAt, row.outcome]), [[started, earlier, "done"]]);
    const entries = projection.runLogSnapshot(other.runId).entries;
    assert.deepEqual(entries.map(row => row.event.t), ["transaction.fenced"]);
    const check = () => {
      assert.equal(projection.logHealth().state, "live");
      assert.deepEqual(projection.runFold(runId), live);
      assert.deepEqual(projection.runLogSnapshot(other.runId).entries, entries);
    };
    projection.rebuildFromTimeline();
    check();
    await rebuildInPages(world);
    check();
  } finally {
    await world.dispose();
  }
});

it("replays earlier events and child membership when the parent root arrives last", async () => {
  const world = await makeWorld();
  try {
    const { clock, projection, timeline } = world;
    const owner = { seed: 1, enqueuedAt: clock.now().toISOString() };
    world.authority.put(runRecordOf(owner));
    const traceId = traceOf(1);
    const gate = { workflow: "person-lookup", runId: uuidOf(1), traceId, attempt: 1, spanPath: traceId, gate: "review" };
    const writer = createTimelineEmitter({ repository: timeline, clock });
    writer.emit({ ...gate, t: "gate.opened", ts: clock.now().toISOString() });
    clock.setWall(new Date(clock.nowMs() - 1000));
    writer.emit({ ...gate, t: "gate.resolved", resolutionKey: "approved", resultHash: "b".repeat(64), ts: clock.now().toISOString() });
    const child = queuedEventOf(world, { seed: 2, parentSeed: 1 });
    projection.rebuildFromTimeline();
    assert.equal(projection.logHealth().state, "degraded");
    const parent = queuedEventOf(world, owner);
    await rebuildInPages(world);
    assert.equal(projection.logHealth().state, "live");
    const row = projection.runFold(parent.runId);
    assert.deepEqual(row?.openGates, []);
    assert.deepEqual(row?.resolvedGates.map(entry => entry.gate), ["review"]);
    assert.deepEqual(row?.memberRunIds, [child.runId]);
  } finally {
    await world.dispose();
  }
});
