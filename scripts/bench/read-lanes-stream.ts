import assert from "node:assert/strict";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { systemClock } from "../../src/rules/time/clock.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../src/backend/storage/sqlite/dashboard-read-host.js";
import { createDashboardStreamHub } from "../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { dashboardEventStreamBody } from "../../src/backend/transports/http/subscriptions/sse-response.js";
import { benchPath } from "./bench-workspace.js";
import { runModelStartupHandoff } from "./read-lanes-startup.js";

export async function measureStreamUpdates(database: AuthorityDatabase, lanes: DashboardReadLanes, stateRoot: string) {
  benchPath(stateRoot);
  const slot = database.authority.workerSlots.list("person-lookup").find(row => row.paused && row.retiredAt === null);
  const run = database.authority.runs.listPage({ offset: 0, limit: 1 })[0];
  if (slot === undefined || run === undefined) throw new Error("stream-bench-seed-missing");
  const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
  const projection = await runModelStartupHandoff({ history: database.history.dashboardHistory(), lanes, stateRoot });
  const hub = createDashboardStreamHub({ projection, modelStream: lanes, backfillGaps: { detected: () => assert.fail("unexpected stream gap") } });
  try {
    const connection = await hub.connect({ day });
    const reader = dashboardEventStreamBody(connection).getReader();
    try {
      for (const envelope of connection.initial) {
        if ((await reader.read()).done) throw new Error("stream-bench-handoff-incomplete");
        if (envelope.type === "snapshot") assert.equal(envelope.payload.workerCards.find(card => card.workerId === slot.workerId)?.directive, "pause");
      }
      const samples = [];
      for (const paused of [false, true, false, true, false]) {
        const pending = reader.read();
        database.withAuthorityTransaction(authority => authority.workerSlots.setPaused({ workerId: slot.workerId, paused, now: systemClock.now().toISOString() }));
        const started = systemClock.monotonicMs();
        const committed = database.changes.capturedChangeKey().changeLogSeq;
        const signal = AbortSignal.timeout(10_000);
        const cancel = () => { connection.close(); };
        signal.addEventListener("abort", cancel, { once: true });
        const result = await pending.finally(() => signal.removeEventListener("abort", cancel));
        const deliveryMs = systemClock.monotonicMs() - started;
        assert.ok(!result.done);
        const line = new TextDecoder().decode(result.value).split("\n").find(text => text.startsWith("data: "));
        assert.ok(line);
        const update = DashboardStreamEnvelopeSchema.parse(JSON.parse(line.slice(6)));
        assert.ok(update.type === "snapshot" && update.payload.day === day && update.position === committed);
        assert.equal(update.payload.workerCards.find(card => card.workerId === slot.workerId)?.directive, paused ? "pause" : "run");
        samples.push({ committed, published: update.position, deliveryMs, bytes: result.value.byteLength });
      }
      return samples;
    } finally { await reader.cancel(); }
  } finally { hub.close(); }
}
