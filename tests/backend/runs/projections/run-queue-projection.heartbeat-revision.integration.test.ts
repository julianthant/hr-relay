import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { queueDaySnapshotRun } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import type { RunQueueProjectionChange } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import { advanceQueueRevision } from "../../../../src/models/dashboard/queue-revision.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { DAY, instantOffsetOf, makeWorld, runRecordOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const worlds: DashboardWorld[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const world of worlds.splice(0)) await world.dispose();
});

const WORKER = "person-lookup-worker-1";
const running = (elapsedMs: number) => ({ state: "running", workerId: WORKER, currentNodeId: "lookup", claimedAt: instantOffsetOf(0),
  heartbeatAt: instantOffsetOf(0, elapsedMs) });

async function journalWorld(descriptor?: typeof personLookupDescriptor) {
  const journal = { position: 0, runIds: [] as string[], evidenceRunIds: [] as string[] };
  const world = await makeWorld({ descriptors: { resolve: () => descriptor }, runStateFacts: { list: () => [], lastClaim: () => undefined,
    changes: after => after === journal.position ? { position: journal.position, runIds: [], evidenceRunIds: [] }
      : { position: journal.position, runIds: journal.runIds, evidenceRunIds: journal.evidenceRunIds } } });
  worlds.push(world);
  const fold = (records: readonly RunRecord[], evidenceRunIds: readonly string[] = []): string[] => {
    for (const record of records) world.authority.put(record);
    journal.position += 1;
    journal.runIds = records.map(record => record.envelope.runId);
    journal.evidenceRunIds = [...evidenceRunIds];
    const changes: RunQueueProjectionChange[] = [];
    const stop = world.projection.onChange(change => changes.push(change));
    try { world.projection.ingestAuthority(); } finally { stop(); }
    return changes.map(change => change.kind === "patch" ? change.patch.operation : change.kind);
  };
  return { world, fold };
}

const claimedLookup = (seed: number, version: number) => runRecordOf({ seed, descriptor: personLookupDescriptor,
  claimGeneration: 1, version, lifecycle: running(version * 5_000) });
const member = (version: number) => runRecordOf({ seed: 2, parentSeed: 1, shape: "operation-member", claimGeneration: 1, version,
  lifecycle: running(version * 5_000) });

it.each([
  ["a claimed standalone run", (version: number) => claimedLookup(5, version)],
  ["a claimed run with a pause requested", (version: number) => RunRecordSchema.parse({ ...claimedLookup(6, version),
    pause: { origin: "operator", state: "requested", commandId: uuidOf(40), requestedAt: instantOffsetOf(0, 100) } })],
  ["a parked write", (version: number) => runRecordOf({ seed: 7, version, descriptor: personLookupDescriptor,
    lifecycle: { state: "parked-write", writeIntentId: uuidOf(91), intentGeneration: 1, parkedAt: instantOffsetOf(0),
      code: "unknown", message: "Check whether the change was saved." } })],
])("matches a fresh Queue projection for %s when the revision advances", async (_name, record) => {
  const { world } = await journalWorld(personLookupDescriptor);
  const first = record(1);
  world.authority.put(first);
  world.projection.rebuildFromAuthority();
  const before = world.projection.buildDashboardDayWire(DAY).queueSurfaces.find(surface => surface.runId === first.envelope.runId);
  assert.ok(before);
  assert.ok(before.actions.some(action => action.kind === "command"));
  const renewed = record(2);
  world.authority.put(renewed);
  world.projection.refreshRun(renewed.envelope.runId);
  const after = world.projection.buildDashboardDayWire(DAY).queueSurfaces.find(surface => surface.runId === renewed.envelope.runId);
  assert.deepEqual(JSON.parse(JSON.stringify(advanceQueueRevision(before, { rowRevision: renewed.version, updatedAt: renewed.updatedAt }))),
    JSON.parse(JSON.stringify(after)));
});

it("advances a family heartbeat after unrelated standalone checkpoints without a day read", async () => {
  const { world, fold } = await journalWorld();
  Object.assign(world.authority, { requiresDaySnapshot: queueDaySnapshotRun });
  const standalone = runRecordOf({ seed: 9, claimGeneration: 1, lifecycle: running(0) });
  world.authority.put(runRecordOf({ seed: 1, shape: "operation" }));
  world.authority.put(member(1));
  world.authority.put(standalone);
  world.projection.rebuildFromAuthority();
  assert.deepEqual(fold([member(2)]), ["advance-queue-revision"]);
  for (const version of [3, 4]) {
    fold([standalone], [standalone.envelope.runId]);
    assert.deepEqual(fold([member(version)]), ["advance-queue-revision"]);
  }
  assert.deepEqual(fold([member(5)], [uuidOf(2)]), ["snapshot"]);
});

it("reads retained batches and pools once while their tables are unchanged", async () => {
  const { world, fold } = await journalWorld();
  const batches = Array.from({ length: 200 }, (_, index) => ({ sessionId: uuidOf(500 + index), version: 1 }));
  const listRunBatches = vi.fn(() => batches);
  const listWorkerPools = vi.fn(() => []);
  Object.assign(world.authority, { requiresDaySnapshot: queueDaySnapshotRun, workerTablesKey: () => 1, listRunBatches, listWorkerPools });
  world.authority.put(runRecordOf({ seed: 1, shape: "operation" }));
  for (let seed = 2; seed < 6; seed += 1) world.authority.put(runRecordOf({ seed, parentSeed: 1, shape: "operation-member" }));
  world.projection.rebuildFromAuthority();
  const poll = (fingerprint: string) => world.projection.pollBackground(async ({ after }) => ({
    through: after, cursor: after, records: [],
    workers: { fingerprint: FingerprintSchema.parse(fingerprint.repeat(64)), next: null, slotWorkflows: [], batchVersions: [], heldDuoLeases: [] },
  }), world.clock.nowMs(), () => ({ readUnchanged: true, startupUnchanged: true }));
  await poll("a");
  listRunBatches.mockClear();
  listWorkerPools.mockClear();
  for (const [seed, fingerprint] of [[2, "b"], [3, "c"], [4, "d"]] as const) {
    assert.deepEqual(fold([runRecordOf({ seed, parentSeed: 1, shape: "operation-member", version: 2, displayName: `Renamed ${String(seed)}` })]), ["snapshot"]);
    await poll(fingerprint);
  }
  assert.ok(listRunBatches.mock.calls.length <= 1, `listed retained batches ${String(listRunBatches.mock.calls.length)} times`);
  assert.ok(listWorkerPools.mock.calls.length <= 1, `listed worker pools ${String(listWorkerPools.mock.calls.length)} times`);
});
