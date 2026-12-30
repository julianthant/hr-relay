import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { DAMAGED_ENDING } from "../../../../src/models/dashboard/projection.js";
import { queueDaySnapshotRun } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { OcrReviewRefusedError, OcrReviewUnsupportedFormatError } from "../../../../src/backend/processing/ocr/review-authority.js";
import { declareProjectionWorker, makeWorld, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import type { createRunQueueProjection, RunQueueProjectionChange } from "../../../../src/backend/runs/projections/run-queue-projection.js";

afterEach(() => { vi.restoreAllMocks(); });

it.each(["reviewAvailable", "recordMembers"])("isolates a refused %s read to its Queue row", async read => {
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined, changes: () => ({ position: 0, runIds: [], evidenceRunIds: [] }),
  } });
  const { authority, projection } = world;
  try {
    authority.put(runRecordOf({ seed: 1, shape: "operation" }));
    authority.put(runRecordOf({ seed: 2, displayName: "Other record" }));
    let refusal = new OcrReviewRefusedError();
    const hook: Pick<Parameters<typeof createRunQueueProjection>[0]["authority"], "reviewAvailable" | "recordMembers"> =
      read === "reviewAvailable" ? {
        reviewAvailable(runId) {
          if (runId === uuidOf(1)) throw refusal;
          return false;
        },
      } : {
        recordMembers(run) {
          if (run.envelope.runId === uuidOf(1)) throw refusal;
          return undefined;
        },
      };
    Object.assign(authority, hook);
    projection.rebuildFromAuthority();
    const readPair = () => {
      const [refused, neighbor] = projection.queueSurfaces([uuidOf(1), uuidOf(2)]);
      assert.equal(neighbor?.pauseControl?.state, "running");
      return refused;
    };
    const affected = readPair();
    assert.equal(affected?.cardLine, "Could not load records");
    assert.deepEqual(affected.actions, []);
    assert.ok(!affected.availableSections.includes("review"));
    assert.equal(affected.pauseControl?.state, "unavailable");
    assert.ok(!("recordMembers" in affected));
    refusal = new OcrReviewUnsupportedFormatError();
    assert.deepEqual(readPair(), affected);
    Object.assign(authority, { unreadableEnding: (run: ReturnType<typeof runRecordOf>) => run.envelope.runId === uuidOf(1) });
    assert.equal(projection.queueSurface(uuidOf(1))?.cardLine, DAMAGED_ENDING);
    assert.deepEqual(projection.queueSurface(uuidOf(2))?.displayName, { state: "present", value: "Other record" });
    assert.equal(projection.health().state, "live");
  } finally {
    await world.dispose();
  }
});

async function emergencyContactBatch(daySnapshots: boolean) {
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined, changes: () => ({ position: 0, runIds: [], evidenceRunIds: [] }),
  } });
  const { authority, projection, runReader } = world;
  if (daySnapshots) Object.assign(authority, { requiresDaySnapshot: queueDaySnapshotRun });
  authority.put(runRecordOf({ seed: 1, shape: "operation" }));
  authority.put(runRecordOf({ seed: 2, parentSeed: 1, shape: "operation" }));
  for (let offset = 0; offset < 60; offset += 1) {
    authority.put(runRecordOf({ seed: offset + 3, parentSeed: 2, shape: "operation-member" }));
    authority.put(runRecordOf({ seed: offset + 63, parentSeed: 1 }));
  }
  for (let seed = 200; seed < 300; seed += 1) authority.put(runRecordOf({ seed }));
  projection.rebuildFromAuthority();
  const list = vi.spyOn(runReader, "list");
  const read = vi.spyOn(runReader, "read");
  const projected = vi.fn(() => undefined);
  Object.assign(authority, { recordMembers: projected });
  const observe = (publish: () => void) => {
    list.mockClear();
    read.mockClear();
    projected.mockClear();
    const changes: RunQueueProjectionChange[] = [];
    const stop = projection.onChange(change => changes.push(change));
    try { publish(); } finally { stop(); }
    const decoded = read.mock.calls.length + list.mock.results.reduce((total, result) =>
      total + (result.type === "return" && result.value.state === "listed" ? result.value.rows.length : 0), 0);
    return { changes, work: { decoded, projected: projected.mock.calls.length } };
  };
  const refresh = (runIds: readonly string[]) => observe(() => {
    for (const runId of runIds) projection.refreshRun(runId);
  });
  return { world, authority, projection, refresh, observe };
}

it("refreshes a commanded lookup by re-projecting only its row and ancestors", async () => {
  const batch = await emergencyContactBatch(false);
  try {
    batch.authority.put(runRecordOf({ seed: 63, parentSeed: 1, version: 2, displayName: "Renamed lookup" }));
    const { changes, work } = batch.refresh([uuidOf(63)]);
    assert.deepEqual(work, { decoded: 2, projected: 2 });
    assert.ok(changes.length > 0);
    assert.deepEqual(batch.projection.queueSurface(uuidOf(63))?.displayName, { state: "present", value: "Renamed lookup" });
    assert.equal(batch.projection.health().state, "live");
  } finally {
    await batch.world.dispose();
  }
});

it("publishes a day snapshot for a commanded batch member without re-projecting the batch", async () => {
  const batch = await emergencyContactBatch(true);
  try {
    batch.authority.put(runRecordOf({ seed: 63, parentSeed: 1, version: 2, displayName: "Renamed lookup" }));
    const { changes, work } = batch.refresh([uuidOf(63)]);
    assert.deepEqual(work, { decoded: 2, projected: 0 });
    assert.deepEqual(changes.map(change => change.kind), ["snapshot"]);
  } finally {
    await batch.world.dispose();
  }
});

it("keeps bulk command refresh work proportional to the commanded runs", async () => {
  const batch = await emergencyContactBatch(true);
  try {
    const targets = [63, 64, 65];
    for (const seed of targets) batch.authority.put(runRecordOf({ seed, parentSeed: 1, version: 2, displayName: "Renamed lookup" }));
    const { work } = batch.refresh(targets.map(uuidOf));
    assert.deepEqual(work, { decoded: 6, projected: 0 });
  } finally {
    await batch.world.dispose();
  }
});

it.each([
  { state: "admitted", position: 0, decoded: 0 },
  { state: "behind", position: 1, decoded: 222 },
])("publishes worker changes with the run index $state", async ({ position, decoded }) => {
  const batch = await emergencyContactBatch(false);
  try {
    Object.assign(batch.authority, { changeKey: () => 1 });
    batch.projection.reconcileWorkerAuthority();
    vi.spyOn(batch.authority.runStateFacts, "changes").mockReturnValue({ position, runIds: [], evidenceRunIds: [] });
    declareProjectionWorker(batch.authority, "person-lookup-worker-1", 1);
    const { changes, work } = batch.observe(() => batch.projection.reconcileWorkerAuthority());
    assert.deepEqual(work, { decoded, projected: 0 });
    assert.deepEqual(changes.map(change => change.kind), ["snapshot"]);
    assert.equal(batch.projection.health().state, "live");
  } finally {
    await batch.world.dispose();
  }
});
