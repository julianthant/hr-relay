import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import type { LogAppendResult } from "../../../../src/backend/storage/events/log-mutations.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { readTimelineRecords } from "../../../../src/backend/storage/events/timeline-reader.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/index.js";
import type { TimelineEventRecord } from "../../../../src/models/events/timeline.js";
import { type RunRecord, RunRecordSchema } from "../../../../src/models/run/record.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import {
  AFTER_NOW, CLOCK, admissionFor, backupDirectory, createImportedTimelineFixtureWriter, emitQueuedSpan, openDatabase, testRoot,
} from "./storage-recovery-fixtures.js";

function captureQueuedRoot(database: ReturnType<typeof openDatabase>, run: RunRecord) {
  const captured = captureLogs(database);
  try {
    database.withAuthorityTransaction(({ runs, timelineEvents }) => {
      assert.equal(runs.enqueue(run).state, "inserted");
      const event = runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Run queued" });
      createTimelineEmitter({ repository: timelineEvents, clock: CLOCK }).emit(event);
      assert.equal(captured.mutations.length, 0);
    });
    assert.equal(captured.mutations.length, 1);
    const [mutation] = captured.mutations;
    assert.ok(mutation?.kind === "append");
    const { payload } = mutation.record;
    assert.ok(payload.kind === "span" && payload.event.t === "run.queued");
    assert.equal(payload.event.attempt, run.envelope.attempt);
    assert.equal(payload.event.ts, QUEUED_RUN.envelope.enqueuedAt);
    assert.equal(mutation.record.recordedAt, QUEUED_RUN.envelope.enqueuedAt);
    return mutation;
  } finally {
    captured.unbind();
  }
}

describe("fail-closed degraded boot and read-only doctor", () => {
  it("refuses a missing span corpus when exact authority proves runs already exist", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.deepEqual(report.spanAuthority, {
      state: "degraded", streamRunCount: 0, liveRunCount: 0, deleted: [],
      problems: [{ state: "missing-span", runId: QUEUED_RUN.envelope.runId }],
    });
  });

  it("accepts a missing span corpus only for the exact never-produced authority baseline", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    openDatabase(authorityPath);

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.deepEqual(report.spanAuthority, {
      state: "reconciled",
      streamRunCount: 0,
      liveRunCount: 0,
      deleted: [],
    });
  });

  it("names a span-known run missing from exact live and archived authority", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    openDatabase(authorityPath);
    emitQueuedSpan(root);

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.deepEqual(report.spanAuthority, {
      state: "degraded",
      streamRunCount: 1,
      liveRunCount: 0,
      deleted: [],
      problems: [{ state: "missing", runId: QUEUED_RUN.envelope.runId }],
    });
  });

  it("classifies priority drift in the exact live task tuple", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    emitQueuedSpan(root, {
      ...QUEUED_RUN,
      envelope: { ...QUEUED_RUN.envelope, priority: "interactive" },
    });

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.equal(report.spanAuthority.state, "degraded");
    if (report.spanAuthority.state !== "degraded") throw new Error("live priority drift must degrade reconciliation");
    const problem = report.spanAuthority.problems[0];
    assert.equal(problem?.state, "malformed");
    if (problem?.state !== "malformed") throw new Error("expected live priority mismatch diagnosis");
    assert.equal(problem.table, "runs");
    assert.match(problem.summary, /priority "interactive" does not match runs authority "bulk"/);
  });

  it("classifies a full queued-root tuple that disagrees with its exact live authority", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    emitQueuedSpan(root, {
      ...QUEUED_RUN,
      envelope: {
        ...QUEUED_RUN.envelope,
        workflow: "foreign-workflow",
        traceId: "fw-170001-1111",
        attempt: 2,
      },
    }, true);

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.equal(report.spanAuthority.state, "degraded");
    if (report.spanAuthority.state !== "degraded") throw new Error("foreign queued root must degrade reconciliation");
    assert.equal(report.spanAuthority.liveRunCount, 0);
    assert.equal(report.spanAuthority.problems.length, 1);
    const problem = report.spanAuthority.problems[0];
    assert.equal(problem?.state, "malformed");
    if (problem?.state !== "malformed") throw new Error("expected malformed full-tuple diagnosis");
    assert.equal(problem.table, "runs");
    assert.match(problem.summary, /workflow.*foreign-workflow.*person-lookup/);
    assert.match(problem.summary, /traceId.*fw-170001-1111.*pl-170000-2222/);
    assert.match(problem.summary, /finalAttempt 2.*runs authority 1/);
  });

  it("classifies a queued root whose span path is not its frozen trace root", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    createImportedTimelineFixtureWriter({ stateRoot: root, clock: CLOCK, pid: 4242 }).emit({
      t: "run.queued",
      kind: "run",
      ts: QUEUED_RUN.envelope.enqueuedAt,
      workflow: QUEUED_RUN.envelope.workflow,
      runId: QUEUED_RUN.envelope.runId,
      attempt: QUEUED_RUN.envelope.attempt,
      traceId: QUEUED_RUN.envelope.traceId,
      spanPath: `${QUEUED_RUN.envelope.traceId}/foreign-root`,
      itemId: QUEUED_RUN.envelope.itemId,
      shape: QUEUED_RUN.envelope.shape,
      priority: QUEUED_RUN.envelope.priority,
      dryRun: QUEUED_RUN.envelope.dryRun,
      actorId: "local-operator",
      title: "malformed root path fixture",
      descriptorVersion: QUEUED_RUN.envelope.descriptorVersion,
      contractFingerprint: QUEUED_RUN.envelope.contractFingerprint,
      resolvedInstance: QUEUED_RUN.envelope.resolvedInstance,
      configFingerprint: QUEUED_RUN.envelope.configFingerprint,
      configSnapshotId: QUEUED_RUN.envelope.configSnapshotId,
    });

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.equal(report.spanAuthority.state, "degraded");
    if (report.spanAuthority.state !== "degraded") throw new Error("foreign root path must degrade reconciliation");
    const problem = report.spanAuthority.problems[0];
    assert.equal(problem?.state, "malformed");
    if (problem?.state !== "malformed") throw new Error("expected malformed root-path diagnosis");
    assert.equal(problem.table, "span_stream");
    assert.match(problem.summary, /root spanPath does not equal traceId/);
  });

  it("classifies task identity that does not remain beneath its exact queued root", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    emitQueuedSpan(root);
    createImportedTimelineFixtureWriter({ stateRoot: root, clock: CLOCK, pid: 4242 }).emit({
      t: "span.started",
      kind: "task",
      ts: QUEUED_RUN.envelope.enqueuedAt,
      workflow: QUEUED_RUN.envelope.workflow,
      runId: QUEUED_RUN.envelope.runId,
      attempt: QUEUED_RUN.envelope.attempt,
      traceId: "pl-170003-9999",
      spanPath: "pl-170003-9999/foreign-task#1.1",
      parentSpanPath: "pl-170003-9999",
      name: "foreign-task",
    });

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.equal(report.spanAuthority.state, "degraded");
    if (report.spanAuthority.state !== "degraded") throw new Error("foreign task identity must degrade reconciliation");
    const problem = report.spanAuthority.problems[0];
    assert.equal(problem?.state, "malformed");
    if (problem?.state !== "malformed") throw new Error("expected malformed task-root diagnosis");
    assert.equal(problem.table, "span_stream");
    assert.match(problem.summary, /span\.started at sha256:(?:[0-9a-f]{4}-){15}[0-9a-f]{4}:\d+ .*traceId.*does not match root/);
    assert.match(problem.summary, /spanPath is not beneath the run root spanPath/);
    assert.match(problem.summary, /parentSpanPath is outside the run root spanPath/);
  });

  it("classifies duplicate run.queued roots instead of collapsing them to one live run id", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    emitQueuedSpan(root);
    emitQueuedSpan(root);

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.equal(report.spanAuthority.state, "degraded");
    if (report.spanAuthority.state !== "degraded") throw new Error("duplicate queued roots must degrade reconciliation");
    assert.equal(report.spanAuthority.streamRunCount, 2);
    assert.equal(report.spanAuthority.liveRunCount, 0);
    assert.equal(report.spanAuthority.problems.length, 2);
    for (const problem of report.spanAuthority.problems) {
      assert.equal(problem.state, "malformed");
      if (problem.state !== "malformed") throw new Error("expected duplicate-root malformed diagnosis");
      assert.equal(problem.table, "span_stream");
      assert.match(problem.summary, /duplicate run\.queued root/);
    }
  });

  it("classifies queued roots whose item attempts appear out of authority order", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    const laterRunId = "99999999-0009-4000-8000-999900000099";
    const laterRun = RunRecordSchema.parse({
      ...QUEUED_RUN,
      envelope: {
        ...QUEUED_RUN.envelope,
        runId: laterRunId,
        traceId: "pl-170002-9999",
        attempt: 2,
        enqueuedAt: AFTER_NOW,
      },
      version: 1,
      createdAt: AFTER_NOW,
      updatedAt: AFTER_NOW,
    });
    database.authority.runs.enqueue(QUEUED_RUN);
    database.authority.runs.enqueue(laterRun);
    emitQueuedSpan(root, laterRun);
    emitQueuedSpan(root, QUEUED_RUN);

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.equal(report.spanAuthority.state, "degraded");
    if (report.spanAuthority.state !== "degraded") throw new Error("out-of-order queued roots must degrade reconciliation");
    assert.equal(report.spanAuthority.streamRunCount, 2);
    const problem = report.spanAuthority.problems.find((problem) => "runId" in problem && problem.runId === QUEUED_RUN.envelope.runId);
    assert.equal(problem?.state, "malformed");
    if (problem?.state !== "malformed") throw new Error("expected out-of-order malformed diagnosis");
    assert.equal(problem.table, "span_stream");
    assert.match(problem.summary, /item attempt 1 did not strictly increase after 2/);
  });

  it.each([
    { delivery: "only attempt two", gap: true },
    { delivery: "both attempts in order", gap: false },
  ])("reconciles same-item queued roots after delivery of $delivery", async ({ gap }) => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const admission = admissionFor(root);
    const database = openDatabase(authorityPath);
    const first = RunRecordSchema.parse(QUEUED_RUN);
    const second = RunRecordSchema.parse({
      ...first,
      envelope: {
        ...first.envelope,
        runId: "99999999-0009-4000-8000-999900000099",
        traceId: "pl-170002-9999",
        attempt: 2,
        enqueuedAt: AFTER_NOW,
      },
      createdAt: AFTER_NOW,
      updatedAt: AFTER_NOW,
    });
    const readLog = () => {
      const reader = openTimelineLogReader(root, admission.profileBinding, 100);
      try {
        return readTimelineRecords(reader);
      } finally {
        reader.close();
      }
    };
    const logs = openLogDatabases(authorityPath, root);
    let captured: ReturnType<typeof captureLogs>;
    try {
      logs.reconcile("startup");
      assert.deepEqual(readLog(), { records: [], cursor: 0 });
      captured = captureLogs(database);
      try {
        for (const run of [first, second]) {
          database.withAuthorityTransaction(repositories => {
            assert.equal(repositories.runs.enqueue(run).state, "inserted");
            createTimelineEmitter({ repository: repositories.timelineEvents, clock: CLOCK })
              .emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Run queued" }));
          });
          assert.equal(captured.mutations.length, run.envelope.attempt);
        }
      } finally {
        captured.unbind();
      }
      assert.deepEqual(logs.apply(gap ? captured.mutations.slice(1) : captured.mutations).results,
        gap ? ["inserted"] : ["inserted", "inserted"]);
    } finally {
      logs.close();
    }
    const [one, two] = captured.mutations;
    assert.ok(one?.kind === "append" && two?.kind === "append");
    assert.notEqual(one.record.eventId, two.record.eventId);
    const authority = readTimelineRecords(database.authority.timelineEvents);
    assert.deepEqual(authority, { cursor: 2, records: [{ ...one.record, cursor: 1 }, { ...two.record, cursor: 2 }] });
    const delivered = { ...two.record, cursor: 1 };
    assert.deepEqual(readLog(), gap ? { cursor: 1, records: [delivered] } : authority);

    for (let boot = 0; boot < 2; boot++) {
      const restarted = openLogDatabases(authorityPath, root);
      try {
        restarted.reconcile("startup");
      } finally {
        restarted.close();
      }
      assert.deepEqual(readTimelineRecords(database.authority.timelineEvents), authority);
      assert.deepEqual(readLog(), authority);
    }
    const queuedRoot = ({ payload }: TimelineEventRecord) => {
      assert.ok(payload.kind === "span" && payload.event.t === "run.queued");
      return [payload.event.runId, payload.event.attempt];
    };
    const roots = [[first.envelope.runId, 1], [second.envelope.runId, 2]];
    assert.deepEqual(authority.records.map(queuedRoot), roots);
    assert.deepEqual(readLog().records.map(queuedRoot), roots);
    const options = {
      stateRootTrustAnchor: root, stateRoot: root, authorityPath, backupDirectory: backupDirectory(root), busyTimeoutMs: 100,
    };
    const readiness = await doctorAuthorityStorage(admission, options, CLOCK, undefined, undefined, true);
    assert.deepEqual(readiness.spanAuthority, { state: "reconciled", streamRunCount: 2, liveRunCount: 2, deleted: [] });
    const report = await doctorAuthorityStorage(admission, options, CLOCK);
    assert.deepEqual(report.spanAuthority, { state: "reconciled", streamRunCount: 2, liveRunCount: 2, deleted: [] });
  });

  it.each(["delayed", "omitted"] as const)("tracks independent publishers with attempt one %s before replay", async delivery => {
    const root = await testRoot();
    const statePath = join(root, "state.db");
    const first = openDatabase(statePath);
    const second = openDatabase(statePath);
    const retry = RunRecordSchema.parse({
      ...QUEUED_RUN,
      envelope: { ...QUEUED_RUN.envelope, runId: "99999999-0009-4000-8000-999900000099", traceId: "pl-170002-9999", attempt: 2 },
    });
    const faults: Error[] = [];
    const admission = admissionFor(root);
    const writer = startLogWriter({ statePath, root, onFault: error => faults.push(error) });
    try {
      await writer.ready;
      const reader = openTimelineLogReader(root, admission.profileBinding, 100);
      try {
        const one = captureQueuedRoot(first, RunRecordSchema.parse(QUEUED_RUN));
        const two = captureQueuedRoot(second, retry);
        assert.notEqual(one.record.eventId, two.record.eventId);
        const authority = { cursor: 2, records: [{ ...one.record, cursor: 1 }, { ...two.record, cursor: 2 }] };
        assert.deepEqual(readTimelineRecords(first.authority.timelineEvents), authority);
        assert.deepEqual(readTimelineRecords(reader), { cursor: 0, records: [] });

        const receipts: [string, LogAppendResult | undefined, Error | undefined][] = [];
        const deliver = async (mutation: typeof one) => {
          writer.publish(mutation, (error, result) => receipts.push([mutation.record.eventId, result, error]));
          await writer.flush();
        };
        await deliver(two);
        const secondOnly = { cursor: 1, records: [{ ...two.record, cursor: 1 }] };
        assert.deepEqual(receipts, [[two.record.eventId, "inserted", undefined]]);
        assert.deepEqual(readTimelineRecords(reader), secondOnly);
        const inverted = { cursor: 2, records: [...secondOnly.records, { ...one.record, cursor: 2 }] };
        if (delivery === "delayed") await deliver(one);
        const expected = delivery === "delayed"
          ? [[two.record.eventId, "inserted", undefined], [one.record.eventId, "inserted", undefined]]
          : [[two.record.eventId, "inserted", undefined]];
        assert.deepEqual(receipts, expected);
        assert.deepEqual(readTimelineRecords(reader), delivery === "delayed" ? inverted : secondOnly);
        await writer.reconcile();
        assert.deepEqual(readTimelineRecords(reader), inverted);
        assert.deepEqual(receipts, expected);
        assert.deepEqual(readTimelineRecords(second.authority.timelineEvents), authority);
      } finally {
        reader.close();
      }
    } finally {
      await writer.close();
    }
    const restarted = startLogWriter({ statePath, root, onFault: error => faults.push(error) });
    try {
      await restarted.ready;
      const reader = openTimelineLogReader(root, admission.profileBinding, 100);
      try {
        assert.deepEqual(readTimelineRecords(reader), readTimelineRecords(second.authority.timelineEvents));
      } finally {
        reader.close();
      }
    } finally {
      await restarted.close();
    }
    assert.deepEqual(faults, []);
  });

  it("accepts a native requeue retaining the immutable run attempt", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    emitQueuedSpan(root);
    createImportedTimelineFixtureWriter({ stateRoot: root, clock: CLOCK, pid: 4242 }).emit({
      t: "run.requeued",
      ts: QUEUED_RUN.envelope.enqueuedAt,
      workflow: QUEUED_RUN.envelope.workflow,
      runId: QUEUED_RUN.envelope.runId,
      attempt: QUEUED_RUN.envelope.attempt,
      traceId: QUEUED_RUN.envelope.traceId,
      spanPath: QUEUED_RUN.envelope.traceId,
      cause: "reassign",
      nextAttempt: QUEUED_RUN.envelope.attempt,
    });

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.deepEqual(report.spanAuthority,{state:"reconciled",streamRunCount:1,liveRunCount: 1, deleted:[]});
  });

  it("names malformed exact task authority instead of selecting another row", async () => {
    const root = await testRoot();
    const authorityPath = join(root, "state.db");
    const database = openDatabase(authorityPath);
    database.authority.runs.enqueue(QUEUED_RUN);
    emitQueuedSpan(root);
    const raw = new DatabaseSync(authorityPath);
    raw.prepare("UPDATE runs SET lifecycle_json = ? WHERE id = ?")
      .run(JSON.stringify({ malformed: true }), QUEUED_RUN.envelope.runId);
    raw.close();

    const report = await doctorAuthorityStorage(admissionFor(root), {
      stateRootTrustAnchor: root,
      stateRoot: root,
      authorityPath,
      backupDirectory: backupDirectory(root),
      busyTimeoutMs: 100,
    }, CLOCK);

    assert.equal(report.spanAuthority.state, "degraded");
    if (report.spanAuthority.state !== "degraded") throw new Error("malformed task authority must degrade reconciliation");
    assert.equal(report.spanAuthority.streamRunCount, 1);
    assert.equal(report.spanAuthority.liveRunCount, 0);
    assert.equal(report.spanAuthority.problems.length, 1);
    const problem = report.spanAuthority.problems[0];
    assert.equal(problem?.state, "malformed");
    if (problem?.state !== "malformed") throw new Error("expected exact malformed task diagnosis");
    assert.equal(problem.runId, QUEUED_RUN.envelope.runId);
    assert.equal(problem.table, "runs");
    assert.equal(problem.summary, "runs authority failed its strict native row validation");
  });
});
