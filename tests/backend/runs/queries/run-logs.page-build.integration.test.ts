import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { dataOriginViewsOf } from "../../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { buildRunLogsSection, buildRunLogsWhole, createRunNoteScanCache } from "../../../../src/backend/runs/queries/run-logs.js";
import * as logRows from "../../../../src/backend/runs/queries/run-log-rows.js";
import * as previews from "../../../../src/backend/runs/queries/run-logs-dry-run.js";
import { LogRowWireSchema, ObservedLogRowWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { personLookupModule } from "../../../support/helpers/registered-workflows.js";

const { world, queuedEventOf, cleanup } = createRunQueueProjectionTestWorld();
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

const TASK_ID = "workflow:person-lookup/read-active-status";
const STATUSES = ["active", "on leave", "retired"];

async function observedRun(statuses = STATUSES, dryRun = false) {
  const w = await world();
  queuedEventOf(w, { seed: 91, dryRun, descriptor: personLookupModule.descriptor });
  const run = w.authority.records.get(uuidOf(91));
  assert.ok(run);
  const at = w.clock.now().toISOString();
  const { runId, traceId } = run.envelope;
  function emit(status: string, attempt = 1) {
    w.writer.emit({ t: "data.observed", ts: at, observedAt: at, workflow: "person-lookup", runId, attempt, traceId,
      spanPath: `${traceId}/active-status#1`, nodeId: "active-status", taskId: TASK_ID,
      points: [{ direction: "read", field: "record", values: [{ key: "record", state: "allowed", classification: "safe-diagnostic",
        transform: "allow", value: { status, internalKey: "undeclared value" } }] }] });
  }
  statuses.forEach(status => emit(status));
  w.projection.ingestFromTimeline();
  let projections = 0;
  const statusField = {
    label: "Status",
    fieldPath: "record.status",
    get kind() {
      projections += 1;
      return "output" as const;
    },
  };
  const depsWith = (step: string) => ({ runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot, projection: w.projection, authority: w.authority,
    descriptors: { resolve: () => ({ dataOrigins: dataOriginViewsOf(personLookupModule)
      .map(origin => origin.taskId === TASK_ID ? { ...origin, step, operatorFields: [statusField] } : origin) }) } });
  return { world: w, run, emit, depsWith, projections: () => projections };
}

type Deps = ReturnType<Awaited<ReturnType<typeof observedRun>>["depsWith"]>;
type Run = Awaited<ReturnType<typeof observedRun>>["run"];

it.each([
  ["first page", (deps: Deps, run: Run) => buildRunLogsSection(deps, run.envelope.runId, undefined, { authority: run })],
  ["whole panel", (deps: Deps, run: Run) => buildRunLogsWhole(deps, run.envelope.runId, undefined, run)],
] as const)("projects each observation once and validates each row once for the %s", async (_name, build) => {
  const f = await observedRun();
  const validated = vi.spyOn(LogRowWireSchema._zod, "run");
  const section = build(f.depsWith("Check status"), f.run);
  assert.ok(section.section === "logs");
  const observed = (section.payload.rows ?? []).filter(row => row.kind === "observed");
  assert.deepEqual(observed.map(row => row.displayFields?.map(field => "value" in field ? field.value : "unread")), STATUSES.map(status => [status]));
  assert.doesNotMatch(JSON.stringify(section), /undeclared value/u);
  assert.equal(f.projections(), STATUSES.length);
  assert.equal(validated.mock.calls.length, section.payload.rows?.length);
  assert.throws(() => build(f.depsWith(""), f.run), /producer/u);
});

it("computes unread fields and the dry-run preview once across two pages", async () => {
  const f = await observedRun(Array.from({ length: 201 }, () => "active"), true);
  const deps = f.depsWith("Check status");
  const unread = vi.spyOn(logRows, "unreadReadFields");
  const preview = vi.spyOn(previews, "dryRunPreviewForLogs");
  const first = buildRunLogsSection(deps, f.run.envelope.runId, undefined, { authority: f.run });
  assert.ok(first.section === "logs" && first.payload.nextCursor.state === "present");
  const second = buildRunLogsSection(deps, f.run.envelope.runId, undefined, { authority: f.run, cursorInput: first.payload.nextCursor.value });
  assert.ok(second.section === "logs");
  assert.equal(second.payload.rows?.length, 1);
  assert.ok(first.payload.dryRunPreview);
  assert.deepEqual(second.payload.dryRunPreview, first.payload.dryRunPreview);
  assert.equal(unread.mock.calls.length, 1);
  assert.equal(preview.mock.calls.length, 1);
});

it("refreshes page summaries when the run or its task fold advances", async () => {
  const f = await observedRun(Array.from({ length: 201 }, () => "active"), true);
  const deps = f.depsWith("Check status");
  const { runId } = f.run.envelope;
  const row = deps.projection.runFold(runId);
  assert.ok(row);
  const unread = vi.spyOn(logRows, "unreadReadFields");
  const preview = vi.spyOn(previews, "dryRunPreviewForLogs");
  const first = buildRunLogsSection(deps, runId, row, { authority: f.run });
  assert.ok(first.section === "logs" && first.payload.nextCursor.state === "present");
  const cursorInput = first.payload.nextCursor.value;
  const authority = RunRecordSchema.parse({ ...f.run, version: f.run.version + 1 });
  buildRunLogsSection(deps, runId, row, { authority, cursorInput });
  assert.equal(unread.mock.calls.length, 2);
  assert.equal(preview.mock.calls.length, 2);
  buildRunLogsSection(deps, runId, { ...row, eventCount: row.eventCount + 1 }, { authority, cursorInput });
  assert.equal(preview.mock.calls.length, 3);
});

it("finishes the original page walk after two newer reads of a growing log", async () => {
  const f = await observedRun(Array.from({ length: 201 }, () => "active"));
  const deps = f.depsWith("Check status");
  const { runId } = f.run.envelope;
  const first = buildRunLogsSection(deps, runId, undefined, { authority: f.run });
  assert.ok(first.section === "logs" && first.payload.nextCursor.state === "present");
  for (const status of ["on leave", "retired"]) {
    f.emit(status);
    deps.projection.ingestFromTimeline();
    const newer = buildRunLogsSection(deps, runId, undefined, { authority: f.run });
    assert.ok(newer.section === "logs" && newer.payload.nextCursor.state === "present");
    assert.notEqual(newer.payload.nextCursor.value, first.payload.nextCursor.value);
  }
  const tail = buildRunLogsSection(deps, runId, undefined, { authority: f.run, cursorInput: first.payload.nextCursor.value });
  assert.ok(tail.section === "logs");
  assert.equal(tail.payload.rows?.length, 1);
  assert.equal(tail.payload.nextCursor.state, "absent");
});

it("retains two distinct snapshots per run and expires only the oldest cursor", async () => {
  const f = await observedRun();
  const cache = createRunNoteScanCache();
  const { runId } = f.run.envelope;
  const start = vi.spyOn(logRows, "logRowOf");
  buildRunLogsSection(f.depsWith("Check status"), runId, undefined, { authority: f.run });
  const entries = start.mock.calls.map(([entry]) => entry);
  assert.equal(entries.length, 3);
  const other = cache.start(uuidOf(92), () => [], 1);
  const held = entries.map((_, index) => cache.start(runId, () => entries.slice(0, index + 1), 1));
  assert.throws(() => cache.resume(runId, held[0].id, 1), /expired/u);
  assert.equal(cache.resume(runId, held[1].id, 1).entries.length, 2);
  assert.equal(cache.resume(runId, held[2].id, 1).entries.length, 3);
  assert.equal(cache.resume(uuidOf(92), other.id, 1), other);
  assert.throws(() => cache.resume(uuidOf(92), held[2].id, 1), /belongs to run/u);
});

it("refuses a log cursor from an earlier attempt of the same run", async () => {
  const f = await observedRun(Array.from({ length: 201 }, () => "active"));
  const deps = f.depsWith("Check status");
  const { runId } = f.run.envelope;
  const first = buildRunLogsSection(deps, runId, undefined, { authority: f.run });
  assert.equal(first.section, "logs");
  if (first.section !== "logs") throw new Error("attempt 1 must return logs");
  assert.equal(first.payload.nextCursor.state, "present");
  if (first.payload.nextCursor.state !== "present") throw new Error("attempt 1 must return a continuation");
  const cursor = first.payload.nextCursor.value;
  const attempt2 = RunRecordSchema.parse({ ...f.run, envelope: { ...f.run.envelope, attempt: 2 } });
  f.world.authority.put(attempt2);
  f.world.persistRunOwner(attempt2);
  f.emit("on leave", 2);
  assert.throws(
    () => buildRunLogsSection(deps, runId, undefined, { authority: attempt2, cursorInput: cursor }),
    /unavailable or expired; restart from the first page/u,
  );
  const fresh = buildRunLogsSection(deps, runId, undefined, { authority: attempt2 });
  assert.equal(fresh.section, "logs");
  if (fresh.section !== "logs") throw new Error("attempt 2 must return logs");
  assert.equal(fresh.payload.nextCursor.state, "present");
  if (fresh.payload.nextCursor.state !== "present") throw new Error("attempt 2 must return a continuation");
  const tail = buildRunLogsSection(deps, runId, undefined, { authority: attempt2, cursorInput: fresh.payload.nextCursor.value });
  assert.equal(tail.section, "logs");
  if (tail.section !== "logs") throw new Error("attempt 2 tail must return logs");
  assert.equal(tail.payload.rows?.some(row => row.kind === "observed" && row.attempt === 1), true);
  assert.equal(tail.payload.rows?.some(row => row.kind === "observed" && row.attempt === 2), true);
});

it("validates each protected panel observation once and masks its value and display field", async () => {
  const f = await observedRun(["10800000", "retired"]);
  const run: Run = { ...f.run, input: { ...f.run.input, parsed: { ...f.run.input.parsed, value: { emplId: "10800000" }, protectedBindings: [
    { kind: "test-data-local", inputPath: "emplId", name: "personLookupCanaryEid", sourceId: uuidOf(99) },
  ] } } };
  const validated = vi.spyOn(ObservedLogRowWireSchema._zod, "run");
  const { payload } = buildRunLogsWhole(f.depsWith("Check status"), run.envelope.runId, undefined, run);
  assert.doesNotMatch(JSON.stringify(payload), /10800000|undeclared value/u);
  assert.deepEqual(payload.rows?.map(row => row.kind === "observed" && row.displayFields?.[0]), [
    { direction: "read", label: "Status", value: "Redacted" },
    { direction: "read", label: "Status", value: "retired" },
  ]);
  assert.equal(validated.mock.calls.length, 2);
});
