import assert from "node:assert/strict";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, it, vi } from "vitest";
import type * as WriteSafety from "../../../../../src/backend/app/composition/dashboard/write-safety.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { readRunPanel } from "../../../../../src/backend/runs/queries/run-detail.js";
import { LanePanelSchema, requestRunRead } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import * as LogWriter from "../../../../../src/backend/storage/events/log-writer.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import type { DebugEventEmitter } from "../../../../../src/backend/logs/debug-events.js";
import { DashboardWorkflowSourceRefusedError } from "../../../../../src/models/config/dashboard-workflow-sources.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import type { StreamRow } from "../../../../../src/models/dashboard/subscription.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { startAdmissionFixture } from "../../../../support/helpers/backend/start-admission-world.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

const configured = vi.hoisted(() => {
  const sources: Record<string, string> = {}, original: Record<string, string> = {};
  return { sources, original };
});
vi.mock("../../../../../config/dashboard-workflow-sources.json", async importOriginal => {
  const real = await importOriginal<{ default: Record<string, string> }>();
  Object.assign(configured.original, real.default);
  Object.assign(configured.sources, real.default);
  return { default: configured.sources };
});

const wiring = vi.hoisted(() => {
  const composed: (Parameters<typeof WriteSafety.composeWriteSafety>[0] & ReturnType<typeof WriteSafety.composeWriteSafety>)[] = [];
  return { composed, flushes: 0 };
});
vi.mock("../../../../../src/backend/app/composition/dashboard/write-safety.js", async importOriginal => {
  const real = await importOriginal<typeof WriteSafety>();
  return { ...real, composeWriteSafety: (input: Parameters<typeof real.composeWriteSafety>[0]) => {
    const result = real.composeWriteSafety(input);
    wiring.composed.push({ ...input, ...result });
    return result;
  } };
});

vi.mock("../../../../../src/backend/storage/events/log-writer.js", async importOriginal => {
  const real = await importOriginal<typeof LogWriter>();
  return { ...real, startLogWriter: (input: Parameters<typeof real.startLogWriter>[0]) => real.startLogWriter({
    ...input,
    createWorker(entry, options) {
      const worker = new Worker(entry, options);
      const post = worker.postMessage.bind(worker);
      vi.spyOn(worker, "postMessage").mockImplementation((request: unknown, transfer) => {
        if (request !== null && typeof request === "object" && "kind" in request && request.kind === "flush") wiring.flushes++;
        post(request, transfer);
      });
      return worker;
    },
  }) };
});

afterEach(() => {
  wiring.composed.length = 0;
  wiring.flushes = 0;
  for (const id of Object.keys(configured.sources)) Reflect.deleteProperty(configured.sources, id);
  Object.assign(configured.sources, configured.original);
});

function queuedRun({ context: { database }, clock }: Awaited<ReturnType<typeof startAdmissionFixture>>) {
  const config = database.authority.runtimeConfig.get();
  assert.ok(config);
  const seed = RunRecordSchema.parse(personLookupQueuedRun());
  const run = RunRecordSchema.parse({ ...seed, envelope: { ...seed.envelope, configFingerprint: config.configFingerprint,
    configSnapshotId: config.configSnapshotId }, input: { ...seed.input, workbookReferences: [] } });
  database.withAuthorityTransaction(({ runs, runStateFacts }) => {
    assert.equal(runs.enqueue(run).state, "inserted");
    runStateFacts.admit(run.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run", subtitle: null });
  });
  const repository = database.authority.timelineEvents;
  createTimelineEmitter({ repository, clock }).emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Fixture run" }));
  const writer = createNoteTimelineWriter({ repository, clock });
  const { runId, traceId, attempt, workflow, enqueuedAt } = run.envelope;
  return { runId, day: searchPartitionDay(new Date(enqueuedAt)),
    note: (message: string) => writer.emitNote({ workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message }) };
}

function firstPanelRow(rows: readonly StreamRow[]) {
  return rows.find(row => row.model === "run-panel");
}

it("serves the run panel before its deadline while an unrelated flush remains open", async () => {
  const fixture = await startAdmissionFixture();
  try {
    const composed = wiring.composed.at(-1);
    assert.ok(composed);
    const writer = LogWriter.activeLogWriter(join(composed.stateRoot, "state.db"));
    assert.ok(writer);
    const { runId, day, note } = queuedRun(fixture);
    note("First committed line");
    note("Second committed line");
    await writer.flush();
    await readRunPanel(composed.runDetailDeps, runId, new AbortController().signal);

    const diagnostics: unknown[] = [];
    const emit: DebugEventEmitter["emit"] = input => { diagnostics.push(input); };
    const hub = createDashboardStreamHub({ projection: composed.projection, backfillGaps: { detected: () => assert.fail("unexpected cursor gap") },
      runPanels: { read: (id, signal) => readRunPanel(composed.runDetailDeps, id, signal), describeRefusal: failureStatus },
      readDiagnostics: { writer: { emit }, onLoggingFault: () => assert.fail("unexpected logging fault") } });
    let flushing: Promise<void> | undefined;
    try {
      await writer.withPausedQueue(async () => {
        let flushed = false;
        flushing = writer.flush().then(() => { flushed = true; });
        const connection = await hub.connect({ day, run: runId }, AbortSignal.timeout(15_000));
        try {
          let panel = firstPanelRow(connection.initial.flatMap(envelope => "rows" in envelope ? envelope.rows : []));
          while (panel === undefined) {
            const envelope = await connection.next();
            assert.ok(envelope, "the stream closed before the run panel");
            if ("rows" in envelope) panel = firstPanelRow(envelope.rows);
          }
          assert.equal(flushed, false, "the unrelated flush is still queued");
          assert.equal(panel.value.state, "available", JSON.stringify(diagnostics));
          assert.deepEqual(panel.value.logs.rows.flatMap(row => row.kind === "note" ? [row.note.message] : []), ["First committed line", "Second committed line"]);
        } finally { connection.close(); }
      });
    } finally {
      hub.close();
      await flushing;
    }
  } finally { await fixture.close(); }
});

for (const value of ["mock", "visible"]) it(`dashboard start refuses a "${value}" workflow source with a named error naming the workflow and the value`, async () => {
  configured.sources.separations = value;
  await assert.rejects(startAdmissionFixture(), (error: unknown) => {
    assert.ok(error instanceof DashboardWorkflowSourceRefusedError);
    assert.equal(error.name, "DashboardWorkflowSourceRefusedError");
    assert.equal(error.workflowId, "separations");
    assert.equal(error.value, value);
    assert.match(error.message, new RegExp(`separations.*"${value}"`, "u"));
    return true;
  });
});

it.each([["separations", "assistant-only"], ["ucpath-check", "served"]])(
  "refuses source %s=%s when it disagrees with Assistant-only admission", async (workflowId, value) => {
    configured.sources[workflowId] = value;
    await assert.rejects(startAdmissionFixture(), { name: "DashboardWorkflowSourceRefusedError", workflowId, value });
  },
);

it("asks the writer to flush and includes every line queued before the panel read", async () => {
  const fixture = await startAdmissionFixture();
  try {
    const composed = wiring.composed.at(-1);
    assert.ok(composed);
    const writer = LogWriter.activeLogWriter(join(composed.stateRoot, "state.db"));
    assert.ok(writer);
    const { runId, note } = queuedRun(fixture);
    const { response, priorFlushes } = await writer.withPausedQueue(() => {
      note("First queued line");
      note("Second queued line");
      const priorFlushes = wiring.flushes;
      const response = requestRunRead(composed.runDetailDeps, { kind: "panel", runId, captures: { state: "absent", reason: "no captures" } });
      return Promise.resolve({ response, priorFlushes });
    });
    const body = await response;
    assert.equal(wiring.flushes, priorFlushes + 1, "the panel requests a flush of its pending log batch");
    assert.ok(body);
    const panel = LanePanelSchema.parse(JSON.parse(body));
    assert.deepEqual(panel.logs.rows.flatMap(row => row.kind === "note" ? [row.note.message] : []), ["First queued line", "Second queued line"]);
  } finally {
    await fixture.close();
  }
});
