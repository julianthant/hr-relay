import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { it, vi } from "vitest";
import { createWorkerLogChannel } from "../../../../src/backend/runtime/workers/worker-child-channel.js";
import { createWorkerLogReceiver } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { WorkerLogMessageSchema } from "../../../../src/backend/runtime/workers/worker-messages.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { appendLocalDebug, importAvailableBootDiagnostics, importLocalDebugLogViaWriter, readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { DebugTimelineAppendSchema, type LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import { withStagedHistory } from "../../../../src/backend/storage/maintenance/isolated-history-import.js";
import { hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { deriveItemId } from "../../../../src/rules/identity/identifiers.js";
import { IsoInstantSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { boundProfileCredentials, openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { openAuthorityHarness, personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";

function ssePair() {
  const connectionId = randomUUID();
  const at = "2026-11-28T20:00:00.000Z";
  return (["started", "settled"] as const).map(phase => DebugTimelineAppendSchema.parse({
    schemaVersion: 1, eventId: randomUUID(), scope: { kind: "transport", connectionId },
    occurredAt: at, recordedAt: at, retentionDate: "2026-11-28", source: { kind: "native" },
    payload: { kind: "debug", event: { category: "sse", phase, correlationId: connectionId, build: "fixture", pid: 1 } },
  }));
}

function stalledThread() {
  return new Worker(`const { parentPort } = require("node:worker_threads");
    parentPort.on("message", request => { if (request === "fixture-exit") parentPort.close(); });`, { eval: true, execArgv: [] });
}

function stalledWriter() {
  const thread = stalledThread();
  const exit = thread.terminate.bind(thread);
  const terminate = vi.spyOn(thread, "terminate").mockResolvedValue(1);
  const faults: Error[] = [];
  const createWorker = vi.fn(() => thread);
  const writer = startLogWriter({ statePath: `${randomUUID()}.db`, root: ".", createWorker, onFault: error => faults.push(error) });
  return { writer, thread, terminate, exit, createWorker, faults };
}

it("accepts writer replies queued while the host was blocked past each deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { writer, thread, exit, faults } = stalledWriter();
  const deliver = async (reply: unknown, deadline: number) => {
    setImmediate(() => { thread.emit("message", reply); });
    vi.advanceTimersByTime(deadline);
    await nextTurn();
    assert.deepEqual(faults, []);
  };
  try {
    await deliver({ kind: "ready" }, 30_000);
    await writer.ready;
    const flush = writer.flush();
    await deliver({ kind: "committed", through: 1, rows: [], notes: [] }, 30_250);
    await flush;
    const sample = writer.sampleStateVersion();
    await deliver({ kind: "state-version", id: 1, version: 7 }, 30_000);
    assert.equal(await sample, "1:7");
    const close = writer.close();
    await deliver({ kind: "committed", through: 2, rows: [], notes: [] }, 30_000);
    thread.postMessage("fixture-exit");
    await close;
  } finally {
    try { await exit(); } finally { vi.useRealTimers(); }
  }
});

it("lets startup finish slow reconciliation before timing pending commits", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { writer, thread, exit, faults } = stalledWriter();
  try {
    const flushed = writer.flush().catch((error: unknown) => error);
    thread.emit("message", { kind: "reconciling" });
    await vi.advanceTimersByTimeAsync(65_000);
    assert.deepEqual(faults, []);

    thread.emit("message", { kind: "ready" });
    thread.emit("message", { kind: "committed", through: 1, rows: [], notes: [] });
    await writer.ready;
    assert.equal(await flushed, undefined);
    const closing = writer.close();
    thread.emit("message", { kind: "committed", through: 2, rows: [], notes: [] });
    thread.postMessage("fixture-exit");
    await closing;
  } finally {
    try { await exit(); } finally { vi.useRealTimers(); }
  }
});

it("fails pending reconciliation when a replacement writer never becomes ready", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { writer, thread, exit, createWorker, faults } = stalledWriter();
  const replacement = stalledThread();
  try {
    createWorker.mockReturnValueOnce(replacement);
    thread.emit("message", { kind: "ready" });
    const reconciliation = writer.reconcile().catch((error: unknown) => error);
    await exit();
    assert.equal(createWorker.mock.calls.length, 2);
    await vi.advanceTimersByTimeAsync(29_999);
    replacement.emit("message", { kind: "reconciling" });
    assert.deepEqual([...faults], []);

    await vi.advanceTimersByTimeAsync(1);
    await nextTurn();
    assert.equal(faults.length, 1);
    assert.equal(faults[0].message, "log-writer-startup-timeout");
    assert.equal(await reconciliation, faults[0]);
    await assert.rejects(writer.close(), error => error === faults[0]);
    assert.equal(createWorker.mock.calls.length, 2);
  } finally {
    try { await Promise.all([exit(), replacement.terminate()]); } finally { vi.useRealTimers(); }
  }
});

it("waits for shutdown while the writer keeps acknowledging progress", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { writer, thread, exit, faults } = stalledWriter();
  try {
    thread.emit("message", { kind: "ready" });
    writer.publish({ kind: "prune", timelineBefore: "2026-11-28" });
    const closing = writer.close().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    thread.emit("message", { kind: "committed", through: 1, rows: [], notes: [] });
    await vi.advanceTimersByTimeAsync(20_000);
    assert.deepEqual(faults, []);

    thread.emit("message", { kind: "committed", through: 2, rows: [], notes: [] });
    await vi.advanceTimersByTimeAsync(20_000);
    assert.deepEqual(faults, []);
    thread.postMessage("fixture-exit");
    assert.equal(await closing, undefined);
  } finally {
    try { await exit(); } finally { vi.useRealTimers(); }
  }
});

it("aborts a run log wait without dropping its queued work or waiting for a later flush", async () => {
  const { writer, thread, exit } = stalledWriter();
  const post = vi.spyOn(thread, "postMessage");
  try {
    thread.emit("message", { kind: "ready" });
    const runId = RunIdSchema.parse(randomUUID()), otherRunId = RunIdSchema.parse(randomUUID());
    const acknowledged = vi.fn();
    writer.publish({ kind: "purge-runs", runIds: [runId] }, acknowledged);
    const controller = new AbortController();
    const cancelled = writer.waitForRunLogs([runId], controller.signal);
    const survivor = writer.waitForRunLogs([runId]);
    let flushed = false;
    const flushing = writer.flush().then(() => { flushed = true; });
    const reason = new Error("fixture read expired");
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    controller.abort(reason);
    await assert.rejects(cancelled, error => error === reason);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await writer.waitForRunLogs([otherRunId]);
    assert.equal(acknowledged.mock.calls.length, 0);
    assert.deepEqual(post.mock.calls.slice(1), [
      [{ kind: "flush", sequence: 2 }], [{ kind: "flush", sequence: 3 }],
    ]);

    thread.emit("message", { kind: "committed", through: 1, rows: [], notes: [] });
    await survivor;
    assert.equal(acknowledged.mock.calls.length, 1);
    assert.equal(flushed, false);
    thread.emit("message", { kind: "committed", through: 3, rows: [], notes: [] });
    await flushing;
    const closing = writer.close();
    thread.emit("message", { kind: "committed", through: 4, rows: [], notes: [] });
    thread.postMessage("fixture-exit");
    await closing;
  } finally { await exit(); }
});

it.each(["startup", "flush"] as const)("reports a stalled log writer during %s before thread exit", async phase => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { writer, thread, terminate, exit, createWorker, faults } = stalledWriter();
  try {
    if (phase === "flush") thread.emit("message", { kind: "ready" });
    const result = (phase === "startup" ? writer.ready : writer.flush()).catch((error: unknown) => error);
    const pending = writer.waitForPending().catch((error: unknown) => error);
    const published = Promise.withResolvers<Error | undefined>();
    writer.publish({ kind: "prune", timelineBefore: "2026-11-28" }, published.resolve);
    await vi.advanceTimersByTimeAsync(31_000);
    await nextTurn();
    assert.equal(faults.length, 1);
    assert.equal(faults[0].message, `log-writer-${phase === "startup" ? "startup" : "commit"}-timeout`);
    assert.equal(await result, faults[0]);
    assert.equal(await pending, faults[0]);
    assert.equal(await published.promise, faults[0]);
    assert.equal(terminate.mock.calls.length, 1);

    const closing = writer.close().catch((error: unknown) => error);
    await exit();
    assert.equal(await closing, faults[0]);
    assert.equal(createWorker.mock.calls.length, 1);
    assert.equal(faults.length, 1);
  } finally {
    try { await exit(); } finally { vi.useRealTimers(); }
  }
});

it("releases a stalled state-version sample so shutdown can drain its reader", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { writer, thread, exit, faults } = stalledWriter();
  try {
    thread.emit("message", { kind: "ready" });
    const sample = writer.sampleStateVersion();
    await vi.advanceTimersByTimeAsync(30_000);
    await nextTurn();
    assert.equal(faults.length, 1);
    assert.equal(faults[0].message, "log-writer-state-version-timeout");
    assert.equal(await sample, undefined);
    const close = writer.close();
    const rejected = assert.rejects(close, error => error === faults[0]);
    await exit();
    await rejected;
  } finally {
    try { await exit(); } finally { vi.useRealTimers(); }
  }
});

it.each(["unacknowledged", "acknowledged"])("retains custody when %s shutdown has no observed thread exit", async state => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { writer, thread, terminate, exit, createWorker, faults } = stalledWriter();
  try {
    thread.emit("message", { kind: "ready" });
    const close = writer.close();
    const outcomes: unknown[] = [];
    const settled = close.then(() => { outcomes.push("closed"); }, (error: unknown) => { outcomes.push(error); });
    if (state === "acknowledged") thread.emit("message", { kind: "committed", through: 1, rows: [], notes: [] });
    await vi.advanceTimersByTimeAsync(31_000);
    await nextTurn();
    assert.equal(faults.length, 1);
    assert.equal(faults[0].message, "log-writer-shutdown-timeout");
    assert.equal(terminate.mock.calls.length, 1);
    assert.equal(outcomes.length, 0);

    await vi.advanceTimersByTimeAsync(5_000);
    const [outcome] = outcomes;
    assert.ok(hasUnprovedSourceClosure(outcome));
    assert.ok(outcome instanceof Error);
    assert.equal(outcome.cause, faults[0]);
    assert.equal(writer.close(), close);
    assert.equal(createWorker.mock.calls.length, 1);
    await settled;
  } finally {
    try { await exit(); } finally { vi.useRealTimers(); }
  }
});

it("accepts BFF debug events while state is locked and drains exact rows in emission order", async () => {
  const { database, path, stateRoot, profile, clock, dispose } = await openAuthorityHarness();
  const faults: Error[] = [];
  const workers: Worker[] = [];
  const firstReply = Promise.withResolvers<unknown>();
  const writer = startLogWriter({ statePath: path, root: stateRoot, onFault: error => faults.push(error),
    createWorker(entry, options) {
      const thread = new Worker(entry, options);
      workers.push(thread);
      thread.once("message", firstReply.resolve);
      return thread;
    },
  });
  const events = ssePair();
  try {
    await writer.ready;
    assert.deepEqual(await firstReply.promise, { kind: "reconciling" });
    assert.deepEqual(workers.map(worker => worker.resourceLimits?.maxYoungGenerationSizeMb), [24]);
    using unbound = AuthorityDatabase.open(profile.admission, { path, busyTimeoutMs: 250, migrationOwner: "unbound-log-test" },
      { clock, credentials: boundProfileCredentials(profile.admission) });
    assert.throws(() => unbound.authority.timelineEvents.append(events[0]), /log-publisher-unavailable/u);
    database.bindLogPublisher(writer.publish, "writer-thread");
    assert.throws(() => database.authority.timelineEvents.append(events[0]), /debug-log-writer-thread-required/u);
    using peer = new DatabaseSync(path);
    peer.exec("BEGIN IMMEDIATE");
    try {
      const committed = events.map(event => writer.appendDebug(event));
      const [results] = await Promise.race([
        Promise.all([Promise.all(committed), writer.flush()]),
        delay(2000, undefined, { ref: false }).then(() => { throw new Error("debug commit waited for the state write lock"); }),
      ]);
      assert.deepEqual(results, ["inserted", "inserted"]);
    } finally { peer.exec("ROLLBACK"); }
    using dashboard = new DatabaseSync(join(stateRoot, "dashboard.db"), { readOnly: true });
    const rows = dashboard.prepare("SELECT id,payload_json FROM debug_events ORDER BY cursor").all();
    assert.deepEqual(rows.map(row => row.id), events.map(event => event.eventId));
    assert.deepEqual(rows.map(row => { const { cursor: _cursor, ...event } = JSON.parse(String(row.payload_json)) as { cursor: number }; return event; }), events);
    assert.deepEqual(faults, []);
  } finally {
    try { await writer.close(); } finally { await dispose(); }
  }
});

it("refuses to persist a run-scoped debug event for an imported-only owner", async () => {
  const source = await openAuthorityHarness();
  try {
    const run = RunRecordSchema.parse(personLookupQueuedRun());
    const { runId, workflow } = run.envelope;
    source.database.authority.runs.enqueue(run);
    const local = await openBoundDatabaseFixture("log-writer-history", source.clock);
    try {
      using archiveSource = new DatabaseSync(source.path, { readOnly: true });
      const { history } = await withStagedHistory(local.profile.admission, stage => {
        stage(archiveSource, IsoInstantSchema.parse(source.clock.now().toISOString()));
        return Promise.resolve({});
      });
      assert.equal(history.runs, 1);
      assert.equal(local.database.authority.runs.get(runId), undefined);
      assert.equal(local.database.history.dashboardHistory().authority.runs.get(runId)?.envelope.runId, runId);

      const faults: Error[] = [];
      const writer = startLogWriter({ statePath: local.path, root: local.stateRoot, onFault: error => faults.push(error) });
      try {
        await writer.ready;
        const debug = createDebugEventWriter({ enqueue: writer.appendDebug, clock: source.clock, build: "fixture" });
        await assert.rejects(debug.emit({ category: "worker", phase: "failed", correlationId: "imported-owner" },
          { kind: "run", runId }, workflow), /timeline-event-owner-missing/u);
        using dashboard = new DatabaseSync(join(local.stateRoot, "dashboard.db"), { readOnly: true });
        assert.deepEqual(dashboard.prepare("SELECT id FROM debug_events WHERE run_id=?").all(runId), []);
        assert.deepEqual(faults, []);
      } finally { await writer.close(); }
    } finally { await local.close(); }
  } finally { await source.dispose(); }
});

it("keeps the worker boot spool when an individual row is refused", async () => {
  const { clock, path, stateRoot, dispose } = await openAuthorityHarness();
  const writer = startLogWriter({ statePath: path, root: stateRoot, onFault: () => {} });
  const child = createWorkerLogChannel();
  const receiver = createWorkerLogReceiver(writer, message => child.receive(message), child.fail);
  child.attach(message => receiver.receive(message));
  try {
    appendLocalDebug({ stateRoot, build: "fixture", now: clock.now(), event: { category: "boot", phase: "failed", pinned: false } });
    const spool = readLocalDebugLog(stateRoot);
    assert.equal(spool.state, "present");
    const record = DebugTimelineAppendSchema.parse(spool.records[0]);
    assert.equal(await writer.appendDebug({ ...record, occurredAt: IsoInstantSchema.parse("2026-11-29T00:00:00.000Z") }), "inserted");
    await assert.rejects(importLocalDebugLogViaWriter(stateRoot, child.appendDebug), /timeline-event-identity-conflict/u);
    await importAvailableBootDiagnostics(stateRoot, child.appendDebug);
    assert.deepEqual(readLocalDebugLog(stateRoot), spool);
    await child.drain();
  } finally {
    try { await writer.close(); } finally { await dispose(); }
  }
});

it.each(["before commit", "after commit before acknowledgment"])("replays the original SSE pair after a writer exit %s", async (window) => {
  const { path, stateRoot, dispose } = await openAuthorityHarness();
  const events = ssePair(), ids = events.map(event => event.eventId), faults: Error[] = [];
  const read = (path: string) => {
    using db = new DatabaseSync(path, { readOnly: true });
    return db.prepare("SELECT cursor,id,payload_json FROM debug_events ORDER BY cursor").all();
  };
  const dashboardPath = join(stateRoot, "dashboard.db");
  let starts = 0, beforeReplay: ReturnType<typeof read> | undefined;
  const writer = startLogWriter({ statePath: path, root: stateRoot, maxWaitMs: 60_000, onFault: error => faults.push(error),
    createWorker(entry, options) {
      starts++;
      if (starts > 1) {
        beforeReplay = read(dashboardPath);
        return new Worker(entry, options);
      }
      const crash = window === "before commit"
        ? `parentPort.on("message", request => { if (request.kind === "flush") process.exit(71); });`
        : `const post = parentPort.postMessage.bind(parentPort);
           parentPort.postMessage = reply => {
             if (reply.kind === "committed" && reply.rows.length > 0) process.exit(72);
             post(reply);
           };`;
      const source = `import { parentPort } from "node:worker_threads";\n${crash}\nawait import(${JSON.stringify(entry.href)});`;
      return new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), options);
    },
  });
  try {
    await writer.ready;
    const receipts = Promise.all(events.map(event => writer.appendDebug(event)));
    await Promise.all([writer.flush(), receipts]);
    const rows = read(dashboardPath);
    assert.deepEqual(rows.map(row => row.id), ids);
    assert.deepEqual(rows.map(row => { const { cursor: _cursor, ...event } = JSON.parse(String(row.payload_json)) as { cursor: number }; return event; }), events);
    assert.deepEqual(beforeReplay, window === "before commit" ? [] : rows);
    assert.equal(starts, 2);
    assert.deepEqual(faults, []);
  } finally {
    try { await writer.close(); } finally { await dispose(); }
  }
});

it("copies only committed notes from a worker channel into the timeline log", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  const faults: Error[] = [];
  const writer = startLogWriter({ statePath: path, root: stateRoot, onFault: error => faults.push(error) });
  const child = createWorkerLogChannel();
  const unbind = database.bindLogPublisher(child.publish);
  const notes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
  const emit = (message: string) => notes.emitNote({ workflow: "person-lookup",
    address: { workerId: "person-lookup-worker-1", spanPath: "worker" }, level: "step", message });
  const read = (db: DatabaseSync) => db.prepare("SELECT json_extract(payload_json,'$.payload.note.message') AS message FROM timeline_events WHERE kind='note' ORDER BY cursor").all().map(row => row.message);
  try {
    await writer.ready;
    assert.throws(() => database.withAuthorityTransaction(() => {
      emit("rolled back note");
      throw new Error("synthetic rollback");
    }), /synthetic rollback/u);
    emit("queued before connection");
    let flushed = false;
    const waiting = child.flush().then(() => { flushed = true; });
    await Promise.resolve();
    assert.equal(flushed, false);
    const received: number[] = [];
    child.attach(raw => {
      const message = WorkerLogMessageSchema.parse(raw);
      if (message.kind === "worker-log-append") {
        received.push(message.seq);
        writer.publish({ kind: "append", record: message.record }, (error, result) => {
          if (error !== undefined) child.fail(error);
          else child.receive({ kind: "worker-log-ack", throughSeq: message.seq,
            rows: [{ sequence: message.seq, eventId: message.record.eventId, result }] });
        });
      } else {
        void writer.flush().then(() => child.receive({
          kind: "worker-log-flushed", requestId: message.requestId, throughSeq: message.throughSeq,
        }), child.fail);
      }
    });
    emit("sent without blocking");
    assert.deepEqual(received, [1, 2]);
    await waiting;
    await child.flush();
    using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
    assert.deepEqual(read(timeline), ["queued before connection", "sent without blocking"]);
    assert.deepEqual(faults, []);
  } finally {
    unbind();
    try { await writer.close(); } finally { await dispose(); }
  }
});

it("preserves each run's state order when four runs send interleaved notes", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  const writer = startLogWriter({ statePath: path, root: stateRoot, onFault: () => {} });
  const channels = Array.from({ length: 4 }, () => {
    const child = createWorkerLogChannel();
    const receiver = createWorkerLogReceiver(writer, message => child.receive(message), child.fail);
    child.attach(message => receiver.receive(message));
    return { child, receiver };
  });
  const channelByRun = new Map<string, ReturnType<typeof createWorkerLogChannel>>();
  let sample: Extract<LogMutation, { kind: "append" }>["record"] | undefined;
  const unbind = database.bindLogPublisher(mutation => {
    if (mutation.kind === "append" && mutation.record.scope.kind === "run") {
      sample ??= mutation.record;
      channelByRun.get(mutation.record.scope.runId)?.publish(mutation);
    }
  });
  try {
    await writer.ready;
    const notes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
    const runs = Array.from({ length: 4 }, (_, index) => {
      const run = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(),
        itemId: deriveItemId("person-lookup", `test-log-run-${index}`) }));
      database.authority.runs.enqueue(run);
      channelByRun.set(run.envelope.runId, channels[index].child);
      return run;
    });
    const messages = ["first", "second", "third"];
    await Promise.all(runs.map(async ({ envelope }) => {
      for (const message of messages) {
        await Promise.resolve();
        notes.emitNote({ workflow: envelope.workflow, address: {
          runId: envelope.runId, attempt: envelope.attempt, traceId: envelope.traceId, spanPath: envelope.traceId,
        }, level: "step", message });
      }
    }));
    await Promise.all(channels.map(({ child }) => child.drain()));
    assert.ok(channels.every(({ receiver }) => receiver.drained));
    const receiver = createWorkerLogReceiver(writer, () => {}, () => {});
    assert.ok(sample);
    assert.throws(() => receiver.receive({ kind: "worker-log-append", seq: 2, record: sample }), /worker-log-sequence-gap/u);
    assert.throws(() => receiver.receive({ kind: "worker-log-flush", requestId: randomUUID(), throughSeq: 1 }),
      /worker-log-flush-sequence-invalid/u);
    using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
    const read = timeline.prepare("SELECT json_extract(payload_json,'$.payload.note.message') AS message FROM timeline_events WHERE run_id=? AND kind='note' ORDER BY cursor");
    for (const { envelope } of runs) assert.deepEqual(read.all(envelope.runId).map(row => row.message), messages);
  } finally {
    unbind();
    try { await writer.close(); } finally { await dispose(); }
  }
});

it("commits pending debug appends before a prune removes them", async () => {
  const { path, stateRoot, dispose } = await openAuthorityHarness();
  const faults: Error[] = [];
  const writer = startLogWriter({ statePath: path, root: stateRoot, onFault: error => faults.push(error) });
  try {
    await writer.ready;
    const events = ssePair();
    const inserts = Promise.all(events.map(event => writer.appendDebug(event)));
    writer.publish({ kind: "prune", debugBefore: "2026-11-29" });
    await writer.waitForPending();
    assert.deepEqual(await inserts, ["inserted", "inserted"]);
    using dashboard = new DatabaseSync(join(stateRoot, "dashboard.db"), { readOnly: true });
    for (const event of events) assert.equal(dashboard.prepare("SELECT id FROM debug_events WHERE id=?").get(event.eventId), undefined);
    assert.deepEqual(faults, []);
  } finally {
    try { await writer.close(); } finally { await dispose(); }
  }
});

it("keeps committed debug appends when a prune aborts before writer replay", async () => {
  const { path, stateRoot, dispose } = await openAuthorityHarness();
  const dashboardPath = join(stateRoot, "dashboard.db");
  const events = ssePair();
  const faults: Error[] = [];
  const errors: string[] = [];
  let beforeReplay: unknown[] | undefined;
  let starts = 0;
  const writer = startLogWriter({
    statePath: path, root: stateRoot, maxWaitMs: 60_000, onFault: error => faults.push(error),
    createWorker(entry, options) {
      if (++starts === 2) {
        using db = new DatabaseSync(dashboardPath);
        beforeReplay = db.prepare("SELECT id FROM debug_events ORDER BY cursor").all().map(row => row.id);
        db.exec("DROP TRIGGER abort_debug_prune");
      }
      const worker = new Worker(entry, options);
      worker.once("error", error => errors.push(String(error)));
      return worker;
    },
  });
  try {
    await writer.ready;
    using db = new DatabaseSync(dashboardPath);
    db.exec(`CREATE TRIGGER abort_debug_prune BEFORE DELETE ON debug_events
      BEGIN SELECT RAISE(ABORT, 'debug-prune-aborted'); END`);
    const receipts = Promise.all(events.map(event => writer.appendDebug(event)));
    writer.publish({ kind: "prune", debugBefore: "2026-11-29" });
    const [results] = await Promise.all([receipts, writer.waitForPending()]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /debug-prune-aborted/u);
    assert.deepEqual(beforeReplay, events.map(event => event.eventId));
    assert.deepEqual(results, ["existing", "existing"]);
    assert.deepEqual(faults, []);
  } finally {
    try { await writer.close(); } finally { await dispose(); }
  }
});

it("reports repeated retention conflicts without restarting the writer or dropping an append", async () => {
  const { writer, thread, exit, faults, createWorker } = stalledWriter();
  try {
    thread.emit("message", { kind: "ready" });
    await writer.ready;
    for (const through of [1, 2]) {
      writer.publish({ kind: "prune", debugBefore: "2099-01-01" });
      thread.emit("message", { kind: "prune-deferred" });
      thread.emit("message", { kind: "committed", through, rows: [], notes: [] });
      await writer.waitForPending();
    }
    assert.deepEqual(faults.map(error => error.message), ["log-prune-owner-changed", "log-prune-owner-changed"]);
    const [record] = ssePair();
    assert.ok(record);
    const appended = writer.appendDebug(record);
    thread.emit("message", { kind: "committed", through: 3, rows: [{ sequence: 3, eventId: record.eventId, result: "inserted" }], notes: [] });
    assert.equal(await appended, "inserted");
    writer.publish({ kind: "prune", debugBefore: "2099-01-01" });
    thread.emit("message", { kind: "committed", through: 4, rows: [], notes: [] });
    await writer.waitForPending();
    assert.equal(createWorker.mock.calls.length, 1);
    assert.equal(faults.length, 2);
    const closing = writer.close();
    thread.emit("message", { kind: "committed", through: 5, rows: [], notes: [] });
    thread.postMessage("fixture-exit");
    await closing;
  } finally { await exit(); }
});
