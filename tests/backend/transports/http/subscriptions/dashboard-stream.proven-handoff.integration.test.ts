import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { DAY, claimRunOf, queuedEventOf, taskEventsOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { disposeLaneResources, laneHarness, lastRead, tick } from "./dashboard-stream.lane-harness.js";

afterEach(disposeLaneResources);

async function opening(withPatch = false) {
  const lane = await laneHarness({ positioned: true, retention: 2, status: true });
  const { w, fold, reads, publish, status, hub } = lane;
  if (withPatch) {
    queuedEventOf(w, { seed: 1 });
    claimRunOf(w, 1);
    fold();
  }
  const result = Promise.allSettled([hub.connect({ day: DAY })]);
  for (const id of ["a", "b", "c"]) {
    const read = lastRead(reads);
    const reply = read.capture();
    if (withPatch && id === "c") {
      taskEventsOf(w, 1, "searching");
      fold();
      assert(lane.changes.some(change => change.kind === "patch"));
    }
    await publish(id);
    status.move();
    read.answer(reply);
    await tick();
  }
  assert.equal(reads.length, 3);
  assert.equal(lane.proofSignals.length, 1);
  assert.equal(lane.proofSignals[0].aborted, false);
  return { ...lane, result };
}

it("frames one proven inbox past replay eviction and resumes exactly the later live publications", async () => {
  const { result, publish, main, proof, list, hub, sources, status } = await opening();
  status.move();
  await publish("d");
  const cursor = main.cursor();
  proof.resolve({ rows: list(), position: { generation: 1, seq: 4 } });
  const [outcome] = await result;
  assert.equal(outcome.status, "fulfilled");
  const connection = outcome.value;
  await status.settle(status.reads.at(-1), { state: "ready", pending: 0 });
  assert.deepEqual(connection.initial.map(entry => entry.type), ["hello", "snapshot", "health"]);
  const snapshot = connection.initial[1];
  assert(snapshot?.type === "snapshot");
  assert.equal(snapshot.cursor, cursor);
  assert.equal(snapshot.payload.snapshotCursor, cursor);
  const inbox = snapshot.rows.find(row => row.model === "notification-list");
  assert(inbox?.value.state === "available");
  assert.deepEqual(inbox.value.value.map(row => row.count), [4]);
  const updated = await connection.next();
  assert(updated?.type === "change");
  assert.deepEqual(updated.rows.find(row => row.model === "notification-status")?.value,
    { state: "available", value: { state: "ready", pending: 0 } });
  assert.equal(connection.pending, 0);
  await publish("e");
  await publish("f");
  const live = [await connection.next(), await connection.next()];
  assert.deepEqual(live.map(entry => entry?.type === "notification-publication" && entry.publication.sourceId), sources.slice(4));
  connection.close();
  const resumed = await hub.connect({ day: DAY, lastEventId: cursor, lastProjectionGeneration: main.generation() });
  assert.deepEqual(resumed.initial.filter(entry => entry.type === "notification-publication"), live);
  resumed.close();
});

it.each(["patch", "stale", "generation", "deadline", "queued"])("refuses an unproved final inbox handoff on %s", async reason => {
  const { result, proof, proofSignals, list, hub, status, publish, listChanged } = await opening(reason === "patch");
  if (reason === "queued") listChanged();
  await publish("d");
  if (reason === "deadline") {
    const timer = status.armed().at(-1);
    assert(timer);
    timer.task();
  } else {
    proof.resolve({ rows: list(), position: { generation: reason === "generation" ? 2 : 1, seq: reason === "stale" ? 3 : 4 } });
  }
  const [outcome] = await result;
  assert.equal(outcome.status, "rejected");
  assert.equal(proofSignals[0].aborted, true);
  const { status: code, body } = failureStatus(outcome.reason);
  assert.equal(code, 503);
  assert(body.retryable && body.code === "DASHBOARD_SNAPSHOT_OVERTAKEN");
  assert.equal(hub.subscriberCount(), 0);
});
