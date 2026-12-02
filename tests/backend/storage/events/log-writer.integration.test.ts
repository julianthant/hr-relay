import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { it } from "vitest";
import { createWorkerLogChannel } from "../../../../src/backend/runtime/workers/worker-child-channel.js";
import { createWorkerLogReceiver } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { WorkerLogMessageSchema } from "../../../../src/backend/runtime/workers/worker-messages.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { appendLocalDebug, bootDiagnosticsRetained, importLocalDebugLogViaWriter, readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { DebugTimelineAppendSchema, type LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import { withStagedHistory } from "../../../../src/backend/storage/maintenance/isolated-history-import.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { deriveItemId } from "../../../../src/rules/identity/identifiers.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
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

it("commits BFF debug events in emission order while the state write lock is held", async () => {
  const { database, path, stateRoot, profile, clock, dispose } = await openAuthorityHarness();
  const faults: Error[] = [];
  const writer = startLogWriter({ statePath: path, root: stateRoot, onFault: error => faults.push(error) });
  const events = ssePair();
  try {
    await writer.ready;
    using unbound = AuthorityDatabase.open(profile.admission, { path, busyTimeoutMs: 250, migrationOwner: "unbound-log-test" },
      clock, undefined, undefined, undefined, boundProfileCredentials(profile.admission));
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
      assert.equal(local.database.dashboardHistory().authority.runs.get(runId)?.envelope.runId, runId);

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
    await assert.rejects(importLocalDebugLogViaWriter(stateRoot, child.appendDebug), (error: unknown) => {
      assert.match(String(error), /timeline-event-identity-conflict/u);
      assert.equal(bootDiagnosticsRetained(error), true);
      return true;
    });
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
