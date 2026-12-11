import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { composeQueueSummaries } from "../../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerShellEventRoute } from "../../../../../src/backend/transports/http/routes/shell-reads.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { APP_VERSION, DAY, DESCRIPTOR_SET_HASH, makeWorld, queuedEventOf } from "../../../../support/helpers/backend/dashboard-harness.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function openDayStream() {
  const world = await makeWorld();
  cleanups.push(() => world.dispose());
  const selected = queuedEventOf(world, { seed: 1 });
  queuedEventOf(world, { seed: 2, enqueuedAt: "2026-08-04T17:00:00.000Z" });
  const summaries = composeQueueSummaries(world.database);
  const monthReads: [string, string][] = [];
  const unexpected = () => assert.fail("unexpected Activity read or queued publication");
  const reader = new RunRecordService({ database: world.database, clock: world.clock, ids: { uuid: unexpected }, publishQueued: unexpected });
  const projection = createOperatorProjection({
    database: world.database, stateRoot: world.stateRoot, clock: world.clock, appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(world.database.authority),
    descriptors: { resolve: () => undefined }, workerMembers: () => [],
    reader: { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
      summaries: { ...summaries, activity: unexpected, dayCounts(from, to) {
        monthReads.push([from, to]);
        return summaries.dayCounts(from, to);
      } },
    },
  });
  projection.rebuildFromAuthority();
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected backfill gap") } });
  cleanups.push(() => hub.close());
  const app: DashboardApp = new Hono();
  registerShellEventRoute(app, { hub });
  const response = await app.request(`/events/v1?topics=dashboard-day:${DAY}&deferMonthCounts=true`);
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const body = response.body.getReader();
  cleanups.push(() => body.cancel());
  const next = async () => {
    const { value } = await body.read();
    assert.ok(value, "the event stream ended before delivering the frame");
    const data = new TextDecoder().decode(value).split("\n").find(line => line.startsWith("data: "));
    assert.ok(data, "the SSE frame contains an envelope");
    return DashboardStreamEnvelopeSchema.parse(JSON.parse(data.slice(6)));
  };
  return { next, monthReads, selected };
}

it("frames the day without a month-count read, then sends the proved month counts on the same stream", async () => {
  const { next, monthReads, selected } = await openDayStream();
  assert.equal((await next()).type, "hello");
  const snapshot = await next();
  assert.ok(snapshot.type === "snapshot");
  assert.deepEqual(snapshot, { ...snapshot, monthCountsPending: true });
  assert.deepEqual(snapshot.payload.queueSurfaces.map(row => row.runId), [selected.runId]);
  assert.deepEqual(snapshot.payload.monthCounts, []);
  assert.deepEqual(monthReads, []);

  const nextFrame = await next();
  const counts = nextFrame.type === "health" ? await next() : nextFrame;
  assert.ok(counts.type === "change");
  assert.equal(counts.after, snapshot.cursor);
  assert.equal(counts.day, undefined);
  assert.deepEqual(counts, { ...counts, monthCounts: { state: "available", value: [
    { day: DAY, count: 1 }, { day: "2026-08-04", count: 1 },
  ] } });
  assert.deepEqual(monthReads, [["2026-08-01", "2026-08-31"]]);
});
