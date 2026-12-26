import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail, runDetailLane } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { bindRunDetailReadLane } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { readCommittedRunNotes, readRunPanel, readRunSectionBody } from "../../../../../src/backend/runs/queries/run-detail.js";
import { createWorkerLogChannel } from "../../../../../src/backend/runtime/workers/worker-child-channel.js";
import { createWorkerLogReceiver } from "../../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { startLogWriter } from "../../../../../src/backend/storage/events/log-writer.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { createDashboardBackgroundReader } from "../../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { createDashboardStreamHub, type DashboardStreamConnection } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { dashboardEventStreamBody } from "../../../../../src/backend/transports/http/subscriptions/sse-response.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { createRowStore } from "../../../../../src/dashboard/client/subscriptions/row-store.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { DESCRIPTOR_SET_HASH } from "../../../../support/helpers/backend/dashboard-harness.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";

it.each(["queued", "terminal"] as const)("delivers a committed worker note for a %s dry run within 500 ms and resumes to the same rows as a fresh Logs read", async state => {
  const fixture = await trustWorld();
  const { database, profile, world: { clock } } = fixture;
  const faults: Error[] = [];
  const logs = startLogWriter({ statePath: profile.path, root: profile.stateRoot, onFault: error => faults.push(error) });
  const lanes = createComposedDashboardReadHost({ admission: profile.admission, database, clock, lanes: ["navigation", "model"] });
  const child = createWorkerLogChannel();
  const receiver = createWorkerLogReceiver(logs, message => child.receive(message), child.fail);
  child.attach(message => receiver.receive(message));
  const unbind = database.bindLogPublisher(child.publish);
  try {
    const queued = fixture.create(824);
    createTimelineEmitter({ repository: database.authority.timelineEvents, clock }).emit(
      runQueuedSpanEvent({ run: queued, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
    const run = state === "terminal" ? fixture.cancel(queued, 825) : queued;
    assert.equal(run.lifecycle.state, state);
    assert.equal(run.envelope.dryRun, true);
    const { runId, traceId, attempt, workflow } = run.envelope;
    const day = searchPartitionDay(clock.now());
    const projection = createOperatorProjection({ database, reader: fixture.service, clock, stateRoot: profile.stateRoot,
      appVersion: "0.1.0", descriptorSetHash: DESCRIPTOR_SET_HASH, descriptors: { resolve: () => personLookupDescriptor },
      ledger: createTransactionHistory(database.authority) });
    projection.rebuildFromAuthority();
    const detail = createOperatorRunDetail({ database, projection, runReader: fixture.reader, stateRoot: profile.stateRoot,
      operatorName: () => "Fixture Operator" });
    bindRunDetailReadLane(detail, lanes, runDetailLane, logs.waitForPending);
    await Promise.all([logs.ready, lanes.ready]);
    await readRunPanel(detail, runId, new AbortController().signal);

    const reader = createDashboardBackgroundReader(lanes);
    const poll = () => projection.pollBackground(request => reader.read({ ...request, readLogFiles: true }), clock.nowMs());
    await poll();
    assert.ok(lanes.model?.body(`run-panel:${runId}`));
    let drop = false, dropped = 0, panelReads = 0;
    const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected cursor gap") },
      runPanels: { describeRefusal: failureStatus,
        read(id, signal) {
          panelReads++;
          return readRunPanel(detail, id, signal);
        },
        committedNotes: {
          subscribe: listener => logs.onTimelineCommitted(notes => {
            if (drop) {
              dropped += notes.length;
              return;
            }
            listener(notes);
          }),
          project: (id, records) => readCommittedRunNotes(detail, id, records),
        },
      },
    });
    const rows = createRowStore();
    let connection: DashboardStreamConnection | undefined;
    const resumeCursors: (string | null)[] = [];
    const client = createDashboardClient({
      baseUrl: "http://fixture.test",
      async fetchImpl(url, init) {
        const request = new Request(url, init);
        const path = new URL(request.url);
        if (path.pathname === `/api/v1/runs/${runId}/logs`) {
          return new Response(await readRunSectionBody(detail, runId, "logs", { signal: request.signal }),
            { headers: { "content-type": "application/json" } });
        }
        assert.equal(path.pathname, "/events/v1");
        assert.equal(path.searchParams.get("topics"), `dashboard-day:${day},run:${runId}`);
        const cursor = request.headers.get("last-event-id");
        resumeCursors.push(cursor);
        const next = await hub.connect({ day, run: runId,
          ...(cursor === null ? {} : { lastEventId: cursor, lastProjectionGeneration: Number(request.headers.get("dashboard-projection-generation")) }),
        }, request.signal);
        connection = next;
        request.signal.addEventListener("abort", () => next.close(), { once: true });
        return new Response(dashboardEventStreamBody(next), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const subscription = client.subscribeDay({ day, run: runId, rows, onDay: () => {}, onState: () => {}, reconnectDelayMs: 0 });
    const panelLogs = () => {
      const panel = rows.runPanel(runId);
      assert.ok(panel?.state === "available", panel?.state === "refused" ? `Logs refused: ${panel.error.code}` : "Logs panel missing");
      return { rows: panel.logs.rows, notes: panel.logs.rows.flatMap(row => row.kind === "note" ? [row.note] : []) };
    };
    const noteWriter = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
    const emit = (message: string) => noteWriter.emitNote({ workflow, address: { runId, traceId, attempt, spanPath: traceId },
      level: "step", message });
    let began: number | undefined, receivedMs: number | undefined;
    const unsubscribe = rows.subscribe(() => {
      const panel = rows.runPanel(runId);
      if (began !== undefined && receivedMs === undefined && panel?.state === "available" && panel.logs.rows.filter(row => row.kind === "note").length === 1) {
        receivedMs = systemClock.monotonicMs() - began;
      }
    });
    try {
      await vi.waitFor(() => assert.deepEqual(panelLogs().notes, []), { timeout: 5_000 });
      assert.equal(panelReads, 1);
      began = systemClock.monotonicMs();
      emit("A committed step note");
      await vi.waitFor(() => assert.deepEqual(panelLogs().notes.map(note => note.message), ["A committed step note"]), { timeout: 500 });
      assert.ok(receivedMs !== undefined && receivedMs <= 500, `live note latency: ${String(receivedMs)} ms`);
      assert.equal(panelReads, 1, "the commit reaches Logs without another panel query");

      const beforePoll = projection.logPosition();
      await poll();
      assert.ok(projection.logPosition() > beforePoll);
      assert.equal(panelReads, 1, "folding the delivered note does not reopen the run panel");
      assert.equal(resumeCursors.length, 1);
      const live = await client.runSection(runId, "logs");
      assert.equal(live.section, "logs");
      assert.deepEqual(panelLogs().rows, live.payload.rows);
      assert.deepEqual(panelLogs().notes, live.payload.notes);

      drop = true;
      emit("A missed committed step note");
      await logs.waitForPending();
      assert.equal(dropped, 1);
      assert.equal(panelLogs().notes.length, 1);
      assert.ok(connection);
      connection.close();
      await vi.waitFor(() => assert.equal(panelLogs().notes.length, 2), { timeout: 5_000 });
      assert.equal(resumeCursors.length, 2);
      assert.ok(resumeCursors[1], "the client reconnects with its previous cursor");
      assert.equal(panelReads, 2, "one full panel repairs the missed note on resume");
      await poll();
      assert.equal(panelReads, 2, "the resumed panel already covers the poll");
      const fresh = await client.runSection(runId, "logs");
      assert.equal(fresh.section, "logs");
      assert.deepEqual(panelLogs().rows, fresh.payload.rows);
      assert.deepEqual(panelLogs().notes, fresh.payload.notes);
      assert.deepEqual(faults, []);
    } finally {
      unsubscribe();
      subscription.close();
      hub.close();
    }
  } finally {
    unbind();
    try { await Promise.all([logs.close(), lanes.close()]); }
    finally { await fixture.dispose(); }
  }
});
