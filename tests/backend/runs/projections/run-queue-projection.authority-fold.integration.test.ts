import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { instantOffsetOf, makeWorld, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import type { RunRecord } from "../../../../src/models/run/record.js";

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

it("folds lookup changes in a 122-run batch without rebuilding siblings or unrelated runs", async () => {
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
    for (let seed = 200; seed < 300; seed += 1) authority.put(runRecordOf({ seed }));
    projection.rebuildFromAuthority();
    const list = vi.spyOn(runReader, "list");
    const read = vi.spyOn(runReader, "read");
    const projected = vi.fn(() => undefined);
    // The production parent port reads every sibling row of each parent it is asked about.
    const familyRead = authority.queueParents;
    let parentRows = 0;
    Object.assign(authority, { recordMembers: projected, queueParents: (envelopes: Parameters<typeof familyRead>[0]) => {
      const parents = new Set(envelopes.flatMap(envelope => envelope.parent === undefined ? [] : [envelope.parent.runId]));
      parentRows += [...authority.records.values()].filter(run => run.envelope.parent !== undefined && parents.has(run.envelope.parent.runId)).length;
      return familyRead(envelopes);
    } });
    const fold = (record: RunRecord) => {
      authority.put(record);
      position += 1;
      list.mockClear();
      read.mockClear();
      projected.mockClear();
      parentRows = 0;
      const kinds: string[] = [];
      const stop = projection.onChange(change => kinds.push(change.kind));
      const stringify = vi.spyOn(JSON, "stringify");
      try { projection.ingestAuthority(); } finally { stringify.mockRestore(); stop(); }
      const serialized = stringify.mock.results.flatMap(result => result.type === "return" && typeof result.value === "string" ? [result.value] : []);
      const decoded = read.mock.calls.length + list.mock.results.reduce((total, result) =>
        total + (result.type === "return" && result.value.state === "listed" ? result.value.rows.length : 0), 0);
      return { kinds, work: { decoded, projected: projected.mock.calls.length, parentRows,
        unrelatedSerialized: serialized.some(text => text.includes(uuidOf(250))) } };
    };

    // The first fold authenticates the batch family once; later folds reuse those parent facts.
    assert.deepEqual(fold(runRecordOf({ seed: 63, parentSeed: 1, version: 2, displayName: "Renamed lookup" })).work,
      { decoded: 2, projected: 2, parentRows: 61, unrelatedSerialized: false });
    const finished = fold(runRecordOf({ seed: 63, parentSeed: 1, version: 3, displayName: "Renamed lookup",
      lifecycle: { state: "terminal", outcome: "done", endedAt: instantOffsetOf(0, 1000) } }));
    assert.ok(finished.kinds.includes("snapshot"));
    assert.deepEqual(finished.work, { decoded: 2, projected: 2, parentRows: 0, unrelatedSerialized: false });
    assert.equal(projection.health().state, "live");
    assert.equal(projection.position(), position);
  } finally {
    vi.restoreAllMocks();
    await world.dispose();
  }
});
