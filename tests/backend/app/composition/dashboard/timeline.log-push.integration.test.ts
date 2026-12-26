import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail, runDetailLane, panelCoverageKey } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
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
import { Hono } from "hono";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerShellEventRoute } from "../../../../../src/backend/transports/http/routes/shell-reads.js";
import { VerifiedArtifactSourceMissingError } from "../../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { DashboardStreamEnvelopeSchema, RunPanelSchema } from "../../../../../src/models/dashboard/subscription.js";
import { DiagnosticBundleSchema } from "../../../../../src/models/trust/diagnostic.js";
import { deriveDiagnosticContentDigest } from "../../../../../src/models/trust/diagnostic-capture.js";
import { HASH_B } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { createRowStore } from "../../../../../src/dashboard/client/subscriptions/row-store.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { DESCRIPTOR_SET_HASH, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";

const states = ["queued", "cancelled", "interrupted"] as const;

function prepareRun(fixture: Awaited<ReturnType<typeof trustWorld>>, state: typeof states[number]) {
  const { database, workerId, world } = fixture;
  const queued = fixture.create(824);
  const timeline = createTimelineEmitter({ repository: database.authority.timelineEvents, clock: world.clock });
  timeline.emit(runQueuedSpanEvent({ run: queued, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
  if (state === "queued") return { run: queued, timeline };
  if (state === "cancelled") return { run: fixture.cancel(queued, 825), timeline };
  const now = world.clock.now().toISOString();
  const claimed = database.authority.runs.claimNext({ workflow: personLookupDescriptor.id, workerId, now });
  assert.ok(claimed.state === "claimed");
  const ended = database.authority.runs.transition({
    runId: claimed.run.envelope.runId, expectedVersion: claimed.run.version, now,
    claim: { workerId, claimGeneration: claimed.run.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now },
  });
  assert.ok(ended.state === "applied");
  assert.equal(ended.run.envelope.runId, queued.envelope.runId);
  return { run: ended.run, timeline };
}

it.each(states)("delivers a committed worker note for a %s dry run within 500 ms and resumes to the same rows as a fresh Logs read", async state => {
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
    const { run, timeline } = prepareRun(fixture, state);
    assert.equal(run.lifecycle.state === "terminal" ? run.lifecycle.outcome : run.lifecycle.state, state);
    const fullReads = state === "cancelled" ? 1 : 0;
    assert.equal(run.envelope.dryRun, true);
    const { runId, traceId, attempt, workflow } = run.envelope;
    const day = searchPartitionDay(clock.now());
    const projection = createOperatorProjection({ database, reader: fixture.service, clock, stateRoot: profile.stateRoot,
      appVersion: "0.1.0", descriptorSetHash: DESCRIPTOR_SET_HASH, descriptors: { resolve: () => personLookupDescriptor },
      ledger: createTransactionHistory(database.authority) });
    projection.rebuildFromAuthority();
    let evidence: "saved" | "missing" | "damaged" = "saved";
    const at = clock.now().toISOString();
    const content = {
      runId, origin: { kind: "operator-request", requestedBy: LOCAL_OPERATOR_ACTOR_ID },
      configFingerprint: run.envelope.configFingerprint, descriptorFingerprint: run.envelope.contractFingerprint,
      redaction: { fields: [], warnings: [] },
      attachments: [{ kind: "screenshot", artifactId: uuidOf(3), mediaType: "image/png", byteLength: 1,
        digest: HASH_B, width: 1, height: 1, sensitivity: "restricted" }],
    };
    const bundle = DiagnosticBundleSchema.parse({ ...content, bundleId: uuidOf(4), createdAt: at,
      contentDigest: deriveDiagnosticContentDigest({ ...content, capturedAt: at }),
      retention: { kind: "ordinary", purgeAfter: at } });
    const detail = createOperatorRunDetail({ database, projection, runReader: fixture.reader, stateRoot: profile.stateRoot,
      operatorName: () => "Fixture Operator",
      captures: {
        authority: database.authority.diagnosticBundles,
        artifactReader: {
          prepare: async () => assert.fail("unexpected download"),
          async verify() {
            if (evidence === "missing") throw new VerifiedArtifactSourceMissingError();
            if (evidence === "damaged") throw new Error("damaged fixture");
          },
        },
      } });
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
        coverageKey: () => panelCoverageKey(database, logs, detail, lanes.model),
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
    const app: DashboardApp = new Hono();
    const connect = hub.connect.bind(hub);
    vi.spyOn(hub, "connect").mockImplementation(async (input, signal) => {
      const next = await connect(input, signal);
      connection = next;
      signal?.addEventListener("abort", () => next.close(), { once: true });
      return next;
    });
    registerShellEventRoute(app, { hub });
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
        assert.equal(request.headers.get("dashboard-logs-through"), "1");
        return app.request(request);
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
    async function checkLegacy() {
      const response = await app.request(`/events/v1?topics=dashboard-day:${day},run:${runId}`);
      assert.ok(response.body);
      const body = response.body.getReader();
      const next = async () => {
        const { value } = await body.read();
        assert.ok(value);
        const line = new TextDecoder().decode(value).split("\n").find(item => item.startsWith("data: "));
        assert.ok(line);
        const raw: unknown = JSON.parse(line.slice(6));
        assert.ok(typeof raw === "object" && raw !== null && !("logsThrough" in raw));
        return DashboardStreamEnvelopeSchema.parse(raw);
      };
      try {
        assert.equal((await next()).type, "hello");
        let frame = await next();
        while (frame.type === "health") frame = await next();
        assert.equal(frame.type, "snapshot");
        emit("Older window");
        let note = await next();
        while (note.type === "health") note = await next();
        assert.equal(note.type, "run-notes");
        await poll();
        const update = await next();
        assert.ok(update.type === "change");
        const fresh = await readRunPanel(detail, runId, new AbortController().signal);
        assert.deepEqual(update.rows.find(row => row.model === "run-panel")?.value, RunPanelSchema.parse(JSON.parse(JSON.stringify(fresh))));
      } finally {
        await body.cancel();
      }
    }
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

      const deliveredPanel = rows.runPanel(runId);
      const beforePoll = projection.logPosition();
      await poll();
      assert.ok(projection.logPosition() > beforePoll);
      assert.equal(panelReads, 1 + fullReads, "only the receipt-capable panel needs a full read on poll");
      if (state === "cancelled") await vi.waitFor(() => assert.ok(rows.runPanel(runId) !== deliveredPanel), { timeout: 5_000 });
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
      assert.equal(panelReads, 2 + fullReads, "one full panel repairs the missed note on resume");
      await poll();
      assert.equal(panelReads, 2 + 2 * fullReads, "receipt availability requires another full read after resume");
      const fresh = await client.runSection(runId, "logs");
      assert.equal(fresh.section, "logs");
      assert.deepEqual(panelLogs().rows, fresh.payload.rows);
      assert.deepEqual(panelLogs().notes, fresh.payload.notes);
      drop = false;
      await checkLegacy();
      const fullPoll = async (message: string) => {
        const before = panelReads;
        const previous = rows.runPanel(runId);
        emit(message);
        await vi.waitFor(() => assert.equal(panelLogs().notes.at(-1)?.message, message));
        const delivered = rows.runPanel(runId);
        assert.ok(delivered !== previous);
        await poll();
        const opened = await readRunPanel(detail, runId, new AbortController().signal);
        await vi.waitFor(() => assert.ok(rows.runPanel(runId) !== delivered), { timeout: 5_000 });
        assert.deepEqual(rows.runPanel(runId), RunPanelSchema.parse(JSON.parse(JSON.stringify(opened))));
        assert.equal(panelReads, before + 1);
        return opened;
      };
      if (state === "interrupted") {
        const before = panelReads;
        const previousPosition = projection.logPosition();
        emit("Before pruning");
        await vi.waitFor(() => assert.equal(panelLogs().notes.at(-1)?.message, "Before pruning"));
        await poll();
        assert.ok(projection.logPosition() > previousPosition);
        assert.equal(panelReads, before, "the ended run still qualifies for confirmation before pruning");
        logs.publish({ kind: "prune", timelineBefore: "2099-01-01" });
        await logs.waitForPending();
        const after = await fullPoll("After pruning");
        assert.deepEqual(after.logs.rows.flatMap(row => row.kind === "note" ? [row.note.message] : []), ["After pruning"]);
      }
      database.authority.diagnosticBundles.insert(bundle);
      assert.equal((await fullPoll("Evidence saved")).detail.captures?.state, "available");
      evidence = "missing";
      const missing = (await fullPoll("Evidence missing")).detail.captures;
      assert.ok(missing?.state === "error" && missing.code === "DIAGNOSTIC_BUNDLE_BYTES_MISSING");
      evidence = "damaged";
      const damaged = (await fullPoll("Evidence damaged")).detail.captures;
      assert.ok(damaged?.state === "error" && damaged.code === "DIAGNOSTIC_BUNDLE_CORRUPT");
      assert.equal(database.authority.diagnosticBundles.purge(bundle.bundleId, at), "purged");
      assert.equal((await fullPoll("Evidence removed")).detail.captures?.state, "absent");
      if (state === "queued") {
        const identity = { ts: at, workflow, runId, attempt, traceId, spanPath: traceId };
        timeline.emit({ ...identity, t: "gate.opened", gate: "search-identity" });
        const gate = await fullPoll("After gate");
        assert.ok(gate.detail.timeline.events.some(event => event.native?.nodeId === "search-identity"));
        timeline.emit({ ...identity, t: "transaction.fenced", spanPath: `${traceId}/searching#1.1`, node: "searching", taskId: "ucpath/search-person-org" });
        const fenced = await fullPoll("After write fence");
        assert.ok(fenced.logs.rows.some(row => row.kind === "transaction-fenced"));
      }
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
