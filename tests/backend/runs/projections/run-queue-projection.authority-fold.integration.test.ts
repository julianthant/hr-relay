import assert from "node:assert/strict";
import { it } from "vitest";
import { makeWorld } from "../../../support/helpers/backend/dashboard-harness.js";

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
