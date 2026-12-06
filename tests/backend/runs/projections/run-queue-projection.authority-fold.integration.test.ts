import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { makeWorld, runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

async function authorityFoldWorld() {
  let position = 0;
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined, changes: () => ({ position, runIds: [] }),
  } });
  return {
    projection: world.projection,
    dispose: () => world.dispose(),
    advance() {
      position += 1;
      world.projection.ingestAuthority();
    },
  };
}

it("reports an evicted authority position while preserving the oldest retained cursor", async () => {
  const world = await authorityFoldWorld();
  try {
    const { projection } = world;
    world.advance();
    assert.deepEqual(projection.foldCursor(1), { state: "at", cursor: 1 });
    for (let position = 2; position <= 1025; position += 1) world.advance();
    assert.equal(projection.position(), 1025);
    assert.deepEqual(projection.foldCursor(1), { state: "evicted" });
    assert.deepEqual(projection.foldCursor(2), { state: "at", cursor: 1 });
    assert.deepEqual(projection.foldCursor(1026), { state: "ahead" });
  } finally {
    await world.dispose();
  }
});

it("rejects an aborted wait and resolves a separate wait when authority reaches the position", async () => {
  const world = await authorityFoldWorld();
  try {
    const { projection } = world;
    const controller = new AbortController();
    const reason = new Error("queue-day-wait-aborted");
    const rejected = assert.rejects(projection.whenFolded(1, controller.signal), error => error === reason);
    const waiting = projection.whenFolded(1);
    controller.abort(reason);
    await rejected;
    assert.equal(projection.position(), 0);

    world.advance();
    await waiting;
    assert.equal(projection.position(), 1);
  } finally {
    await world.dispose();
  }
});

it("folds one changed lookup in a 122-run batch without rebuilding its siblings", async () => {
  const target = runRecordOf({ seed: 63, parentSeed: 1 });
  let position = 0;
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [target.envelope.runId] }),
  } });
  try {
    const { authority, projection, runReader } = world;
    authority.put(runRecordOf({ seed: 1, shape: "operation" }));
    authority.put(runRecordOf({ seed: 2, parentSeed: 1, shape: "operation" }));
    for (let offset = 0; offset < 60; offset += 1) {
      authority.put(runRecordOf({ seed: offset + 3, parentSeed: 2, shape: "operation-member" }));
      authority.put(runRecordOf({ seed: offset + 63, parentSeed: 1 }));
    }
    authority.put(runRecordOf({ seed: 123 }));
    projection.rebuildFromAuthority();
    const list = vi.spyOn(runReader, "list");
    const read = vi.spyOn(runReader, "read");
    const projected = vi.fn(() => undefined);
    Object.assign(authority, { recordMembers: projected });
    const parents = vi.spyOn(authority, "queueParents");
    authority.put(runRecordOf({ seed: 63, parentSeed: 1, version: 2, displayName: "Renamed lookup" }));
    position += 1;
    projection.ingestAuthority();

    const decoded = read.mock.calls.length + list.mock.results.reduce((total, result) =>
      total + (result.type === "return" && result.value.state === "listed" ? result.value.rows.length : 0), 0);
    assert.deepEqual({ decoded, projected: projected.mock.calls.length, parents: parents.mock.calls.length },
      { decoded: 2, projected: 2, parents: 1 });
    assert.equal(projection.health().state, "live");
    assert.equal(projection.position(), position);
  } finally {
    vi.restoreAllMocks();
    await world.dispose();
  }
});
