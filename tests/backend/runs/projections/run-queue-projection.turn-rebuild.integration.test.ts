import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createRunQueueProjection, type RunQueueProjection } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { APP_VERSION, DAY, DESCRIPTOR_SET_HASH, makeWorld, queuedEventOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";

const RUNS = 250;

function changeLog() {
  const entries: string[] = [];
  return {
    record(runId: string) { entries.push(runId); },
    runStateFacts: {
      list: () => [],
      lastClaim: () => undefined,
      changes: (after?: number) => ({ position: entries.length,
        runIds: after === undefined ? null : entries.slice(after), evidenceRunIds: [] }),
    },
  };
}

function readerOf(world: DashboardWorld) {
  const { runReader } = world;
  return { read: runReader.read.bind(runReader), list: runReader.list.bind(runReader), withRunTreeSnapshot: runReader.withRunTreeSnapshot.bind(runReader) };
}

function projectionOf(world: DashboardWorld, reader = readerOf(world)): RunQueueProjection {
  return createRunQueueProjection({ timeline: world.timeline, reader, stateRoot: world.stateRoot, clock: world.clock,
    appVersion: APP_VERSION, descriptorSetHash: DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(world.database.authority),
    authority: world.authority, descriptors: { resolve: () => undefined }, workerBaseline: "rebuild" });
}

function served(projection: RunQueueProjection) {
  const day = projection.buildDashboardDayWire(DAY);
  return { day: { ...day, projectionGeneration: undefined, snapshotCursor: undefined }, position: projection.position(), health: projection.health() };
}

async function seededWorld() {
  const log = changeLog();
  const world = await makeWorld({ runStateFacts: log.runStateFacts });
  for (let seed = 1; seed <= RUNS; seed += 1) queuedEventOf(world, { seed });
  return { world, log };
}

it("rebuilds the queue projection in pages across turns with the same result as the synchronous rebuild", async () => {
  const { world } = await seededWorld();
  try {
    const reader = readerOf(world);
    const listing = vi.spyOn(reader, "list");
    const turned = projectionOf(world, reader);
    let turns = 0;
    await turned.rebuildFromAuthority(async () => { turns += 1; });
    assert.deepEqual(listing.mock.calls.map(([request]) => request.limit), Array.from({ length: 10 }, () => 25));
    assert.equal(turns, 9);
    const whole = projectionOf(world);
    whole.rebuildFromAuthority();
    assert.deepEqual(served(turned), served(whole));
    assert.equal(served(turned).day.queueSurfaces.length, RUNS);
  } finally { await world.dispose(); }
});

it("restarts a paged rebuild when a run changes between pages and serves what the synchronous rebuild serves", async () => {
  const { world, log } = await seededWorld();
  try {
    const reader = readerOf(world);
    const listing = vi.spyOn(reader, "list");
    const turned = projectionOf(world, reader);
    let changed = false;
    await turned.rebuildFromAuthority(async () => {
      if (changed) return;
      changed = true;
      const added = queuedEventOf(world, { seed: RUNS + 1 });
      log.record(added.runId);
    });
    const offsets = [0, 25, 50, 75, 100, 125, 150, 175, 200, 225, 250];
    assert.deepEqual(listing.mock.calls.map(([request]) => request.cursor?.offset ?? 0), [...offsets, ...offsets]);
    const whole = projectionOf(world);
    whole.rebuildFromAuthority();
    assert.deepEqual(served(turned), served(whole));
    assert.equal(served(turned).day.queueSurfaces.length, RUNS + 1);
  } finally { await world.dispose(); }
});

it("falls back to the synchronous rebuild after three paged attempts that each see a run change", async () => {
  const { world, log } = await seededWorld();
  try {
    const reader = readerOf(world);
    const listing = vi.spyOn(reader, "list");
    const turned = projectionOf(world, reader);
    let seed = RUNS;
    await turned.rebuildFromAuthority(async () => {
      seed += 1;
      log.record(queuedEventOf(world, { seed }).runId);
    });
    assert.equal(listing.mock.calls.filter(([request]) => request.limit === 1000).length, 1);
    assert.equal(listing.mock.calls.filter(([request]) => request.limit === 25 && request.cursor === undefined).length, 3);
    const whole = projectionOf(world);
    whole.rebuildFromAuthority();
    assert.deepEqual(served(turned), served(whole));
  } finally { await world.dispose(); }
});

it("degrades the projection when a paged rebuild read fails", async () => {
  const { world } = await seededWorld();
  try {
    const reader = readerOf(world);
    const turned = projectionOf(world, reader);
    vi.spyOn(reader, "list").mockImplementationOnce(() => { throw new Error("simulated page read failure"); });
    await turned.rebuildFromAuthority(async () => {});
    assert.deepEqual(turned.health(), { state: "degraded", lastError: "authority rebuild failed: simulated page read failure" });
  } finally { await world.dispose(); }
});
