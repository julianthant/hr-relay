import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { composeQueueSummaries } from "../../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { registerShellEventRoute } from "../../../../../src/backend/transports/http/routes/shell-reads.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { composedQueueLane } from "../../../../support/helpers/backend/composed-queue-lane.js";
import { heldReader } from "./dashboard-stream.panel-reader.js";
import { APP_VERSION, DAY, DESCRIPTOR_SET_HASH, makeWorld, queuedEventOf } from "../../../../support/helpers/backend/dashboard-harness.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function openDayStream(refuseCounts = false) {
  const world = await makeWorld();
  cleanups.push(() => world.dispose());
  const selected = queuedEventOf(world, { seed: 1 });
  queuedEventOf(world, { seed: 2, enqueuedAt: "2026-08-04T17:00:00.000Z" });
  const summaries = composeQueueSummaries(world.database);
  const monthReads: [string, string][] = [];
  let queueReads = 0;
  const unexpected = () => assert.fail("unexpected Activity read or queued publication");
  const reader = new RunRecordService({ database: world.database, clock: world.clock, ids: { uuid: unexpected }, publishQueued: unexpected });
  const projection = createOperatorProjection({
    database: world.database, stateRoot: world.stateRoot, clock: world.clock, appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(world.database.authority),
    descriptors: { resolve: () => undefined }, workerMembers: () => [],
    reader: { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
      summaries: {
        ...summaries,
        activity: unexpected,
        dayCounts(from, to) {
          monthReads.push([from, to]);
          if (refuseCounts) throw new Error("synthetic month-count proof refusal");
          return summaries.dayCounts(from, to);
        },
        queue(query) {
          queueReads += 1;
          return summaries.queue(query);
        },
      },
    },
  });
  projection.rebuildFromAuthority();
  const panels = heldReader();
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected backfill gap") },
    runPanels: { read: (runId, signal) => panels.read(runId, signal), describeRefusal: failureStatus } });
  cleanups.push(() => hub.close());
  const app: DashboardApp = new Hono();
  registerShellEventRoute(app, { hub });
  return { selected, monthReads, panelReads: panels.reads, queueReads: () => queueReads,
    open: (options?: RequestInit, run?: string) => readSseDay(app, run === undefined ? DAY : `${DAY},run:${run}`, options) };
}

async function readSseDay(app: DashboardApp, day: string, options?: RequestInit) {
  const response = await app.request(`/events/v1?topics=dashboard-day:${day}&deferMonthCounts=true`, options);
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const body = response.body.getReader();
  const close = () => body.cancel();
  cleanups.push(close);
  const next = async () => {
    const { value } = await body.read();
    assert.ok(value, "the event stream ended before delivering the frame");
    const data = new TextDecoder().decode(value).split("\n").find(line => line.startsWith("data: "));
    assert.ok(data, "the SSE frame contains an envelope");
    return DashboardStreamEnvelopeSchema.parse(JSON.parse(data.slice(6)));
  };
  return { next, close };
}

it("frames the day without a month-count read, then sends the proved month counts on the same stream", async () => {
  const { open, monthReads, queueReads, selected } = await openDayStream();
  const { next } = await open();
  assert.equal((await next()).type, "hello");
  const snapshot = await next();
  assert.ok(snapshot.type === "snapshot");
  assert.deepEqual(snapshot, { ...snapshot, monthCountsPending: true });
  assert.deepEqual(snapshot.payload.queueSurfaces.map(row => row.runId), [selected.runId]);
  assert.deepEqual(snapshot.payload.monthCounts, []);
  assert.deepEqual(monthReads, []);
  const selectedDayReads = queueReads();
  assert.ok(selectedDayReads > 0);

  const nextFrame = await next();
  const counts = nextFrame.type === "health" ? await next() : nextFrame;
  assert.ok(counts.type === "change");
  assert.equal(counts.after, snapshot.cursor);
  assert.equal(counts.day, undefined);
  assert.deepEqual(counts, { ...counts, monthCountResult: { state: "available", value: [
    { day: DAY, count: 1 }, { day: "2026-08-04", count: 1 },
  ] } });
  assert.deepEqual(monthReads, [["2026-08-01", "2026-08-31"]]);
  assert.equal(queueReads(), selectedDayReads, "a proved unchanged day reuses its selected rows");
});

it("reports a refused proof after serving the day snapshot", async () => {
  const { open, monthReads } = await openDayStream(true);
  const { next } = await open();
  assert.equal((await next()).type, "hello");
  const snapshot = await next();
  assert.ok(snapshot.type === "snapshot");
  assert.deepEqual(monthReads, []);
  const nextFrame = await next();
  const refusal = nextFrame.type === "health" ? await next() : nextFrame;
  assert.ok(refusal.type === "change");
  assert.equal(refusal.after, snapshot.cursor);
  assert.deepEqual(refusal, { ...refusal, monthCountResult: { state: "unavailable", code: "DASHBOARD_READ_FAILED" } });
  assert.deepEqual(monthReads, [["2026-08-01", "2026-08-31"]]);
});

it("delivers counts on a resumed connection that closed after its pending snapshot", async () => {
  const { open, monthReads } = await openDayStream();
  const { next, close } = await open();
  assert.equal((await next()).type, "hello");
  const snapshot = await next();
  assert.ok(snapshot.type === "snapshot");
  await close();
  assert.deepEqual(monthReads, []);

  const { next: resumed } = await open({ headers: {
    "Last-Event-ID": snapshot.cursor,
    "Dashboard-Projection-Generation": String(snapshot.payload.projectionGeneration),
  } });
  assert.equal((await resumed()).type, "hello");
  assert.equal((await resumed()).type, "health");
  const handoff = await resumed();
  assert.ok(handoff.type === "change");
  assert.equal(handoff.after, snapshot.cursor);
  const counts = await resumed();
  assert.ok(counts.type === "change");
  assert.equal(counts.after, handoff.cursor);
  assert.deepEqual(counts, { ...counts, monthCountResult: { state: "available", value: [
    { day: DAY, count: 1 }, { day: "2026-08-04", count: 1 },
  ] } });
  assert.deepEqual(monthReads, [["2026-08-01", "2026-08-31"]]);
});

it("sends an opened run's logs before it reads the month counts the day still owes", async () => {
  const { open, monthReads, panelReads, selected } = await openDayStream();
  const { next, close } = await open();
  assert.equal((await next()).type, "hello");
  const snapshot = await next();
  assert.ok(snapshot.type === "snapshot");
  await close();

  const { next: resumed } = await open({ headers: {
    "Last-Event-ID": snapshot.cursor,
    "Dashboard-Projection-Generation": String(snapshot.payload.projectionGeneration),
  } }, selected.runId);
  assert.equal((await resumed()).type, "hello");
  assert.equal((await resumed()).type, "health");
  const logs = resumed();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(panelReads.map(read => read.runId), [selected.runId]);
  assert.deepEqual(monthReads, [], "the count read waits for the logs");

  panelReads[0]?.resolve(1);
  const opened = await logs;
  assert.ok(opened.type === "change");
  assert.deepEqual(opened.rows.map(row => row.model), ["run-panel"]);
  assert.deepEqual(monthReads, [], "the finished logs leave before the count read");
  const counts = await resumed();
  assert.ok(counts.type === "change");
  assert.deepEqual(counts, { ...counts, monthCountResult: { state: "available", value: [
    { day: DAY, count: 1 }, { day: "2026-08-04", count: 1 },
  ] } });
  assert.deepEqual(monthReads, [["2026-08-01", "2026-08-31"]]);
});

it("uses the same proved counts as the full day on the composed navigation lane", async () => {
  const { f, main } = await composedQueueLane(cleanups);
  const day = searchPartitionDay(new Date(f.run.envelope.enqueuedAt));
  const hub = createDashboardStreamHub({ projection: main, backfillGaps: { detected: () => assert.fail("unexpected backfill gap") } });
  cleanups.push(() => hub.close());
  const app: DashboardApp = new Hono();
  registerShellEventRoute(app, { hub });
  const { next } = await readSseDay(app, day);
  assert.equal((await next()).type, "hello");
  const snapshot = await next();
  assert.ok(snapshot.type === "snapshot");
  assert.deepEqual(snapshot, { ...snapshot, monthCountsPending: true });
  assert.deepEqual(snapshot.payload.monthCounts, []);
  const nextFrame = await next();
  const counts = nextFrame.type === "health" ? await next() : nextFrame;
  assert.ok(counts.type === "change");
  assert.deepEqual(counts, { ...counts, monthCountResult: { state: "available", value: [{ day, count: 1 }] } });
});
