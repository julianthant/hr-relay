import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { decodeLaneDay } from "../../../../../src/backend/runs/projections/run-queue-projection.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { WorkerCardWireSchema } from "../../../../../src/models/dashboard/worker-card.js";
import { workerPoolMember, WorkerSlotRecordSchema } from "../../../../../src/models/run/worker-slot.js";
import { DAY, makeWorld, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

it.each([false, true])("releases the open Queue's Duo wait without a commit or worker change (expiry during pinning %s)", async duringPin => {
  const world = await makeWorld();
  const { projection } = world;
  const { id: workflowId } = personLookupDescriptor;
  const workerId = workflowId + "-worker-1", openedAt = world.clock.now().toISOString();
  const slot = WorkerSlotRecordSchema.parse({ workerId, workflow: workflowId, ordinal: 1, poolIndex: 1,
    paused: true, retiredAt: null, createdAt: openedAt, updatedAt: openedAt });
  const day = (signIn: "needs-duo" | "signing-in") => {
    const result = projection.buildLaneDay(DAY);
    result.d.workerAuthority = { state: "present", members: [slot] };
    result.d.workerCards = [WorkerCardWireSchema.parse({
      workerId, workflowId, member: workerPoolMember(slot), state: "idle", directive: "pause",
      startedAt: openedAt, currentRun: { state: "absent", reason: "idle" }, revision: 1,
      browsers: [{ sessionId: uuidOf(2), system: "ucpath", openedAt, signIn }],
    })];
    return JSON.stringify(result);
  };
  const original = day("needs-duo"), after = day("signing-in");
  const validUntil = world.clock.nowMs() + 1000;
  const opening = { ...await projection.requestDashboardDay(DAY), ...decodeLaneDay(original), wire: undefined, foldedHere: false, processRevision: 1, validUntil };
  const reads = vi.spyOn(projection, "requestDashboardDay").mockReturnValue(opening);
  const changes = vi.spyOn(projection, "onChange");
  const wall = vi.spyOn(Date, "now").mockReturnValue(validUntil - 1);
  const opens: number[] = [];
  const { readModel, publish } = createReadModel(request => {
    if (request.kind === "model-open") opens.push(request.request);
  });
  const seq = opening.facts.position;
  publish({ state: "live", seq, views: [], removed: [], acknowledged: 0 });
  const subscribers = new Set<(frame: ModelFrame) => void>();
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { model: readModel, queueFacts: () => ({ revision: 1, facts: {} }),
      onModelFrame(listener) {
        subscribers.add(listener);
        return () => { subscribers.delete(listener); };
      } } });
  try {
    assert.equal(subscribers.size, 1);
    const a = await hub.connect({ day: DAY }), b = await hub.connect({ day: DAY });
    for (const connection of [a, b]) {
      const snapshot = connection.initial.find(message => message.type === "snapshot");
      assert.equal(snapshot?.payload.workerCards[0]?.browsers[0]?.signIn, "needs-duo");
    }
    const last = () => {
      const request = opens.at(-1);
      assert.ok(request);
      return request;
    };
    const send = (body: string, acknowledged: number) => {
      const frame: ModelFrame = { state: "live", seq, acknowledged, removed: [], views: [{
        key: `queue-day:${DAY}`, pinned: true, processRevision: 1, body, ...(body === original ? { validUntil } : {}),
      }] };
      publish(frame);
      for (const deliver of subscribers) deliver(frame);
    };
    const changed = changes.mock.calls[0]?.[0];
    assert.ok(changed);
    const reconcile = () => changed({ kind: "snapshot", position: seq, cursor: projection.takeCursor() });
    const pending = last();
    if (!duringPin) send(original, pending);
    reconcile();
    assert.equal(opens.length, 2);
    wall.mockReturnValue(validUntil);
    reconcile();
    reconcile();
    assert.equal(opens.length, 3);
    send(original, pending);
    assert.equal(a.pending + b.pending, 0);
    send(after, last());
    for (const connection of [a, b]) {
      assert.equal(connection.pending, 1);
      const snapshot = await connection.next();
      assert.ok(snapshot?.type === "snapshot" && snapshot.position === seq);
      assert.equal(snapshot.payload.workerCards[0]?.browsers[0]?.signIn, "signing-in");
    }
    send(after, last());
    reconcile();
    assert.equal(a.pending + b.pending, 0);
    assert.equal(opens.length, 3);
    assert.equal(reads.mock.calls.length, 2);
  } finally {
    hub.close();
    wall.mockRestore();
    await world.dispose();
  }
});
