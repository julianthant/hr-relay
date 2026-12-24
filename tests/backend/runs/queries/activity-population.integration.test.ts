import { runSettlementColumns } from "../../../../src/backend/storage/sqlite/run-settlement-row.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { projectActivityPopulation } from "../../../../src/dashboard/state/activity-population.js";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "csv-parse/sync";
import { z } from "zod";
import { createActivityPopulationService, ActivityPopulationError } from "../../../../src/backend/runs/queries/activity-population.js";
import { createRunSearchIndex } from "../../../../src/backend/storage/sqlite/run-search-index.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-database-admission.js";
import { runRecordOf, uuidOf, traceOf, failureRecordOf, cleanReceiptOf, receiptWithWarningsOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { RunResultRecordSchema, deriveRunResultDigest, deriveTerminalDependencyDigest, createRunTerminalEvidenceResult, deriveTerminalFailureDigest } from "../../../../src/models/run/result.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { historyWorld, historyClock, HISTORY_NOW } from "../../../support/helpers/storage/transaction-history-fixture.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { RunCompletionSchema } from "../../../../src/models/run/completion.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { RunEvidenceReceiptSchema } from "../../../../src/models/trust/evidence.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { queryActivitySummaries } from "../../../../src/backend/runs/queries/activity-summaries.js";
import { createActivityAnalytics } from "../../../../src/backend/runs/queries/activity-analytics.js";
import { TimelineAppendSchema } from "../../../../src/models/events/timeline.js";
import { deriveRunStatus } from "../../../../src/rules/runs/run-status.js";
import { FailureRecordSchema } from "../../../../src/models/trust/failure.js";
import { traceSqliteStatements } from "../../../perf/sqlite-statement-counter.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { createDashboardReadHost } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { ActivityPopulationSelectionSchema } from "../../../../src/models/dashboard/activity.js";
import { DASHBOARD_SLICE_READS_ENTRY, heldActivityRead, sliceBarrier } from "../../../support/fixtures/backend/dashboard-slice-reads.js";
import { SERVER_REGISTRY } from "../../../../src/backend/app/registries/workflow-registry.js";
const registered = { resolve: (id: string) => SERVER_REGISTRY[id]?.descriptor };
const range = { from: "2026-10-01", to: "2026-10-01" };
const at = "2026-10-01T12:00:00.000Z";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
type RunOptions = Omit<Parameters<typeof runRecordOf>[0], "seed">;
function initialRun(seed: number, options: RunOptions) {
  const { lifecycle, enqueuedAt: requestedEnqueue } = options;
  const hasLifecycle = typeof lifecycle === "object" && lifecycle !== null;
  const missingTiming = hasLifecycle && "endedAt" in lifecycle && typeof lifecycle.endedAt === "string" && lifecycle.endedAt < at;
  const settledByTransition = hasLifecycle && "outcome" in lifecycle
    && (lifecycle.outcome === "cancelled" || lifecycle.outcome === "discarded" || lifecycle.outcome === "superseded");
  const source = runRecordOf({ seed, enqueuedAt: missingTiming ? "2026-10-01T11:00:00.000Z" : at, dryRun: true, displayName: `Person ${seed}`, ...options, ...(settledByTransition ? { lifecycle: { state: "queued" } } : {}) });
  const record = RunRecordSchema.parse({ ...source, envelope: { ...source.envelope, enqueuedAt: requestedEnqueue ?? at } });
  return { lifecycle, settledByTransition, record };
}
async function fixture() {
  const profile = await createBoundProfileFixture();
  const { path } = profile;
  const clock = manualClock(new Date(at));
  const database = AuthorityDatabase.open({ path, busyTimeoutMs: 500, migrationOwner: "activity-population-test" }, { clock });
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys=ON");
  const search = createRunSearchIndex(raw);
  search.installTracking();
  const publish = () => {
    let state = search.rebuild({ restart: true, limit: 500 }, database.getMeta().authorityGeneration, at);
    while (state.state === "building") state = search.rebuild({ restart: false, limit: 500 }, database.getMeta().authorityGeneration, at);
  };
  const add = (seed: number, options: RunOptions = {}, failureCode = "FIXTURE_FAILURE", nodeId?: string) => {
    const { lifecycle, settledByTransition, record: initial } = initialRun(seed, options);
    let record = initial;
    let result;
    let failure;
    if (record.lifecycle.state === "terminal" && record.lifecycle.outcome === "done") {
      const output = { schemaHash: "a".repeat(64), value: {} };
      result = RunResultRecordSchema.parse({ runId: record.envelope.runId, workflowId: record.envelope.workflow, attempt: 1,
        descriptorVersion: record.envelope.descriptorVersion, contractFingerprint: record.envelope.contractFingerprint,
        configFingerprint: record.envelope.configFingerprint, configSnapshotId: record.envelope.configSnapshotId,
        resultSchemaHash: output.schemaHash, result: output, resultDigest: deriveRunResultDigest(output),
        dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: record.lifecycle.endedAt });
      record = RunRecordSchema.parse({ ...record, completion: { ...record.completion, resultDigest: result.resultDigest } });
    }
    if (record.lifecycle.state === "terminal" && record.lifecycle.outcome === "failed") {
      const terminalLifecycle = record.lifecycle;
      const completion = RunCompletionSchema.parse(record.completion);
      failure = FailureRecordSchema.parse({ ...failureRecordOf({ seed, code: failureCode, workflow: record.envelope.workflow }), ...(nodeId === undefined ? {} : { nodeId }) });
      record = RunRecordSchema.parse({ ...record, lifecycle: { ...record.lifecycle, errorSummary: failure.summary, diagnosticSafetyVersion: failure.diagnosticSafetyVersion } });
      result = createRunTerminalEvidenceResult(record, { kind: "failed-evidence", failureDigest: deriveTerminalFailureDigest(failure),
        authorization: { kind: "failed", runId: record.envelope.runId, workflowId: record.envelope.workflow,
          attempt: record.envelope.attempt, descriptorVersion: record.envelope.descriptorVersion, contractFingerprint: record.envelope.contractFingerprint,
          expectedVersion: completion.expectedVersion, claim: completion.claim, authorizedAt: terminalLifecycle.endedAt, failureId: failure.failureId } });
    }
    const row = runRecordColumns(record);
    raw.prepare(`INSERT INTO runs(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
    if (failure !== undefined) raw.prepare("INSERT INTO run_failures(id,run_id,fingerprint,code,payload_json,resolution_json,resolution_version,created_at) VALUES(?,?,?,?,?,?,1,?)")
        .run(failure.failureId, failure.runId, failure.fingerprint, failure.code, canonicalJsonStringify(failure), '{"status":"unresolved","version":1}', failure.occurredAt);
    if (result !== undefined) {
      const settlement = runSettlementColumns(record, result);
      raw.prepare(`INSERT INTO run_results (${Object.keys(settlement).join(",")}) VALUES (${Object.keys(settlement).map(() => "?").join(",")})`)
        .run(...Object.values(settlement));
    }
    if (settledByTransition) {
      publish();
      const outcome = testRunService(database, clock).transition({ commandId: uuidOf(seed + 1000), runId: record.envelope.runId, expectedVersion: record.version, lifecycle });
      expect(outcome.state).toBe("applied");
    }
    return record;
  };
  const input = { database, clock, descriptors: registered, ledger: createTransactionHistory(database.authority) };
  const service = createActivityPopulationService(input);
  cleanup.push(async () => { raw.close(); database.close(); await profile.close(); });
  return { database, clock, raw, add, publish, service, input, profile };
}
const done = (ms: number) => ({ state: "terminal" as const, outcome: "done" as const, endedAt: new Date(Date.parse(at) + ms).toISOString() });
const cancelled = (ms: number) => ({ state: "terminal" as const, outcome: "cancelled" as const, endedAt: new Date(Date.parse(at) + ms).toISOString() });
describe("selected Analytics population", () => {
  it("seeks every page of a workflow and matches the synchronous selection across an unrelated commit", async () => {
    const f = await fixture();
    const first = f.add(100, { lifecycle: done(100) });
    for (let seed = 101; seed < 126; seed++) f.add(seed, { lifecycle: done(seed) });
    f.add(126, { workflow: "other-workflow" });
    f.publish();
    const expected = f.service.read(range);
    const chunked = createActivityPopulationService(f.input).readChunks(range);
    expect(f.database.withAuthorityReadSnapshot(() => chunked.next()).done).toBe(false);
    const { value, statements } = traceSqliteStatements(() => {
      for (;;) {
        const step = f.database.withAuthorityReadSnapshot(() => chunked.next());
        if (step.done) return step.value;
      }
    });
    const page = statements.find(({ sql }) => /runs_workflow_day_idx.*\(local_day,id\)>/su.test(sql));
    if (page === undefined) throw new Error("Activity continuation SQL missing");
    const queryPlan = f.raw.prepare(`EXPLAIN QUERY PLAN ${page.sql}`)
      .all("person-lookup", "2026-10-03", range.from, first.envelope.runId, 4);
    expect(JSON.stringify(queryPlan)).toMatch(/SEARCH .*USING INDEX runs_workflow_day_idx.*local_day,id/u);
    expect(JSON.stringify(queryPlan)).not.toMatch(/TEMP B-TREE/u);
    expect(value.population).toHaveLength(27);
    expect(value.population).toEqual(expected.population);
    expect(value.successfulTiming).toEqual(expected.successfulTiming);
    expect(value.snapshot.populationDigest).toEqual(expected.snapshot.populationDigest);
    expect(value.snapshot.populationDigest).toEqual(sha256Hex(canonicalJsonStringify({
      population: value.population, successfulTiming: value.successfulTiming,
    })));
    const barrier = sliceBarrier();
    const lanes = createDashboardReadHost({ admission: f.profile.admission, database: f.database, clock: f.clock,
      lanes: ["navigation"], entry: DASHBOARD_SLICE_READS_ENTRY });
    try {
      await lanes.ready;
      const signingKey = FingerprintSchema.parse("1".repeat(64));
      const pending = lanes.read(heldActivityRead, { signingKey, request: { kind: "population", range } }, barrier.options);
      try {
        await barrier.started();
        const now = f.clock.now().toISOString();
        f.database.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false,
          occurrence: 0, observedAt: now, createdAt: now, samples: [] }));
        barrier.release();
        const laneSelection = z.strictObject({ state: z.literal("served"), body: ActivityPopulationSelectionSchema })
          .parse(JSON.parse((await pending).body)).body;
        expect(laneSelection.population).toEqual(expected.population);
        expect(laneSelection.snapshot.populationDigest).toEqual(expected.snapshot.populationDigest);
      } finally { barrier.release(); await pending.catch(() => {}); }
    } finally { await lanes.close(); }
  });
  it("keeps Activity timing readable when a step note commits between slices", async () => {
    const f = await fixture();
    f.add(100, { lifecycle: done(100) });
    f.publish();
    const logs = openLogDatabases(f.profile.path, f.profile.stateRoot);
    cleanup.unshift(logs.close);
    logs.reconcile();
    const timing = openTimelineLogReader(f.profile.stateRoot, f.profile.admission.profileBinding, 500);
    cleanup.unshift(timing.close);
    const expected = createActivityPopulationService({ ...f.input, ...{ timing } }).read(range);
    const barrier = sliceBarrier();
    const lanes = createDashboardReadHost({ admission: f.profile.admission, database: f.database, clock: f.clock,
      lanes: ["navigation"], entry: DASHBOARD_SLICE_READS_ENTRY });
    try {
      await lanes.ready;
      const signingKey = FingerprintSchema.parse("1".repeat(64));
      const pending = lanes.read(heldActivityRead, { signingKey, readLogTiming: true, request: { kind: "population", range } }, barrier.options);
      try {
        await barrier.started();
        const before = timing.highWaterMark();
        const captured = captureLogs(f.database);
        createNoteTimelineWriter({ repository: f.database.authority.timelineEvents, clock: f.clock }).emitNote({
          workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
          level: "step", message: "Unrelated continuation note",
        });
        logs.apply(captured.mutations);
        expect(timing.highWaterMark()).toBeGreaterThan(before);
        barrier.release();
        const actual = z.strictObject({ state: z.literal("served"), body: ActivityPopulationSelectionSchema })
          .parse(JSON.parse((await pending).body)).body;
        expect(actual.snapshot.populationDigest).toEqual(expected.snapshot.populationDigest);
      } finally { barrier.release(); await pending.catch(() => {}); }
    } finally { await lanes.close(); }
  });
  it("keeps the admitted queue title when the run has no renamed title", async () => {
    const f = await fixture();
    const run = runRecordOf({ seed: 15, enqueuedAt: at, dryRun: true });
    f.database.authority.runs.enqueue(run);
    f.database.authority.runStateFacts.admit(run.envelope.runId,
      { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Synthetic admitted title", subtitle: null });
    f.publish();
    f.database.dashboard.summaryWorkflows();
    const { value, statements } = traceSqliteStatements(() => f.service.read(range));
    expect(value.population.map(row => row.title)).toEqual(["Synthetic admitted title"]);
    const sql = statements.map(statement => statement.sql).join("\n");
    expect(sql).toMatch(/\brun_search\b/iu);
    expect(sql).not.toMatch(/\btimeline_events\b/iu);
  });
  it.each(["invalid", "building"] as const)("refuses untitled runs when search is %s", async state => {
    const f = await fixture();
    f.database.authority.runs.enqueue(runRecordOf({ seed: 15, enqueuedAt: at, dryRun: true }));
    expect(f.service.read(range).population).toHaveLength(1);
    f.raw.prepare("UPDATE database_states SET search_state='invalid', search_generation=? WHERE id=1")
      .run(state === "building" ? f.database.getMeta().authorityGeneration : null);
    expect(() => f.service.read(range)).toThrow("run-search-index-rebuild-required");
    expect(() => createActivityPopulationService(f.input).read(range)).toThrow("run-search-index-rebuild-required");
  });
  it("keeps zero, missing, successful-root timing and terminal duration separate with explicit evidence", async () => {
    const f = await fixture();
    f.add(1, { lifecycle: done(0) });
    f.add(2, { lifecycle: done(1200) });
    f.add(3, { lifecycle: done(-1) });
    f.add(4, { lifecycle: cancelled(10000) });
    const failure = failureRecordOf({ seed: 10, code: "FIXTURE_FAILURE" });
    f.add(10, { lifecycle: { state: "terminal", outcome: "failed", endedAt: "2026-10-01T12:00:05.000Z", failureId: failure.failureId } });
    f.add(5, { lifecycle: done(90000), parentSeed: 1 });
    f.add(6, { workflow: "missing-timing", lifecycle: done(-1) });
    f.add(7, { workflow: "no-success" });
    f.add(8, { workflow: "separations" });
    f.add(9, { workflow: "separations", shape: "operation-member", parentSeed: 8 });
    f.publish();
    const readActivityRuns = vi.spyOn(f.database.dashboard, "readActivityRuns");
    const report = f.service.reports.read(range.from, range.to);
    const reportReads = readActivityRuns.mock.calls.slice();
    expect(reportReads).toEqual([["2026-09-29", "2026-10-03"]]);
    readActivityRuns.mockClear();
    const selected = f.service.read(range);
    expect(selected.report).toEqual(report);
    expect(readActivityRuns.mock.calls).toEqual(reportReads);
    readActivityRuns.mockClear();
    expect(selected.population).toHaveLength(9);
    expect(selected.successfulTiming).toEqual([
      { workflowId: "person-lookup", totalMs: 1200, measured: 2, unmeasured: 1 },
      { workflowId: "separations", totalMs: null, measured: 0, unmeasured: 0 },
      { workflowId: "unavailable-workflow", totalMs: null, measured: 0, unmeasured: 1 },
    ]);
    expect(selected.report.workflows.map(row => ({ workflowId: row.workflowId, typicalTime: row.typicalTime, needsAttention: row.needsAttention }))).toEqual([
      { workflowId: "person-lookup", needsAttention: 1, typicalTime: { measure: "successful-root-run-mean", measuredRuns: 2, unmeasuredRuns: 1, meanMs: { state: "present", value: 600 } } },
      { workflowId: "separations", needsAttention: 0, typicalTime: { measure: "successful-root-run-mean", measuredRuns: 0, unmeasuredRuns: 0, meanMs: { state: "absent", reason: "no successful root run in range carries a duration" } } },
      { workflowId: "unavailable-workflow", needsAttention: 0, typicalTime: { measure: "successful-root-run-mean", measuredRuns: 0, unmeasuredRuns: 1, meanMs: { state: "absent", reason: "no successful root run in range carries a duration" } } },
    ]);
    expect(selected.report.failures[0].sentence).toBe("Relay did not recognize this failure. Open the run in Logs.");
    expect(selected.report.durations.totalMs).toBe(106200);
    expect(selected.report.durations.measuredRuns).toBe(5);
    expect(selected.report.durations.unmeasuredRuns).toBe(2);
    expect(selected.report.people).toMatchObject({ state: "absent", unavailableRows: 2 });
    expect(selected.population.every(row => row.readback === null)).toBe(true);
    expect(JSON.stringify(selected.population)).not.toContain("identity");
    expect(f.service.readSelected(range, selected.snapshot.token, { metric: "failed", page: 0 }).browse?.rows.map(row => row.runId)).toEqual([uuidOf(10)]);
    const browse = f.service.readSelected(range, selected.snapshot.token, { metric: "timed", page: 0 }).browse;
    expect(browse?.rows.map(row => row.runId)).toEqual([uuidOf(1), uuidOf(2)]);
    expect(readActivityRuns).not.toHaveBeenCalled();
  });
  it("serves a failed step, a mixed-outcome day and the median duration", async () => {
    const f = await fixture();
    const searching = personLookupDescriptor.timeline.find(category => category.label === "Search for person");
    const nodeId = searching?.nodes[0]?.id;
    expect(nodeId).toBeTruthy();
    if (nodeId === undefined) throw new Error("person lookup search step has no node");
    const day2 = "2026-10-02T12:00:00.000Z";
    f.add(43, { lifecycle: done(1000) });
    const failure = failureRecordOf({ seed: 40, code: "SESSION_LOST" });
    const failed = f.add(40, { lifecycle: { state: "terminal", outcome: "failed", endedAt: new Date(Date.parse(at) + 4000).toISOString(), failureId: failure.failureId } }, "SESSION_LOST", nodeId);
    f.add(42, { lifecycle: { state: "parked-gate", gateId: "operator-review", parkedAt: at, resumeAt: nodeId } });
    f.add(41, { enqueuedAt: day2, lifecycle: { state: "terminal", outcome: "done", endedAt: new Date(Date.parse(day2) + 3000).toISOString() } });
    f.add(44, { enqueuedAt: day2, lifecycle: { state: "terminal", outcome: "done", endedAt: new Date(Date.parse(day2) + 9000).toISOString() } });
    f.publish();
    const spanPath = `${traceOf(40)}/different-step#1.1`;
    const startedAt = new Date(Date.parse(at) + 1000).toISOString();
    const endedAt = new Date(Date.parse(at) + 4000).toISOString();
    const span = { workflow: "person-lookup", pid: 1, runId: failed.envelope.runId, attempt: 1, traceId: failed.envelope.traceId, spanPath };
    for (const [seed, event] of [[9100, { t: "span.started", kind: "task", name: "SESSION_LOST", ts: startedAt, ...span }], [9101, { t: "span.ended", kind: "task", outcome: "failed", ts: endedAt, ...span }]] as const) {
      f.database.authority.timelineEvents.append(TimelineAppendSchema.parse({
        schemaVersion: 1, eventId: uuidOf(seed), workflow: "person-lookup", scope: { kind: "run", runId: failed.envelope.runId },
        occurredAt: event.ts, recordedAt: event.ts, retentionDate: "2026-10-01", source: { kind: "native" },
        payload: { kind: "span", event },
      }));
    }
    f.database.dashboard.summaryWorkflows();
    const { value: report, statements } = traceSqliteStatements(() => queryActivitySummaries(f.database, { from: "2026-10-01", to: "2026-10-02", generatedAt: at }, {
      descriptors: { resolve: workflow => workflow === "person-lookup" ? personLookupDescriptor : undefined },
      ledger: { foldActivityRange: () => ({ systems: [] }) },
    }));
    expect(statements.map(({ sql }) => sql).join("\n")).not.toMatch(/\btimeline_events\b/iu);
    expect(report.outcomeSplit).toEqual({ done: 3, failed: 1, attention: 1 });
    expect(report.days).toEqual([
      { day: "2026-10-01", runs: 3, outcomes: { done: 1, failed: 1, attention: 1 }, typicalTime: { measuredRuns: 2, medianMs: { state: "present", value: 1000 } } },
      { day: "2026-10-02", runs: 2, outcomes: { done: 2, failed: 0, attention: 0 }, typicalTime: { measuredRuns: 2, medianMs: { state: "present", value: 3000 } } },
    ]);
    expect(report.typicalMedian).toEqual({ measuredRuns: 4, medianMs: { state: "present", value: 3000 } });
    expect(report.durations.medianMs).toEqual({ state: "present", value: 3000 });
    expect(report.workflows.map(row => row.failedAt)).toEqual([[{ state: "known", nodeId, title: "Search for person", runs: 1 }]]);
  });
  it("counts operator attention and excludes cancelled, discarded, superseded, and a queued child wait", async () => {
    const f = await fixture();
    f.add(60, { lifecycle: { state: "parked-write", writeIntentId: uuidOf(60), intentGeneration: 1, parkedAt: at, code: "operator-required", message: "operator must confirm the write" } });
    f.add(61, { lifecycle: { state: "terminal", outcome: "interrupted", endedAt: at } });
    f.add(62, { lifecycle: { state: "parked-gate", gateId: "operator-review", parkedAt: at, resumeAt: "searching" } });
    f.add(63, { lifecycle: cancelled(0) });
    f.add(64, { lifecycle: { state: "terminal", outcome: "discarded", endedAt: at } });
    f.add(65, { lifecycle: { state: "terminal", outcome: "superseded", endedAt: at } });
    f.add(66);
    f.publish();
    const report = queryActivitySummaries(f.database, { ...range, generatedAt: at }, {
      descriptors: registered,
      ledger: { foldActivityRange: () => ({ systems: [] }) },
    });
    const attention = { done: 0, failed: 0, attention: 3 };
    const day = { day: "2026-10-01", runs: 7, outcomes: attention };
    expect(report.outcomeSplit).toEqual(attention);
    expect(report.days).toEqual([expect.objectContaining(day)]);
    expect(report.workflows).toEqual([expect.objectContaining({ workflowId: "person-lookup", outcomes: attention, open: 4, days: [expect.objectContaining(day)] })]);
    expect(report.statuses).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "interrupted", runs: 1 }),
      expect.objectContaining({ status: "blocked", runs: 1 }),
    ]));
    const blockedOnChild = deriveRunStatus({ lifecycle: { state: "queued" }, delegationWait: { nodeId: "searching", state: "blocked" } });
    expect(blockedOnChild).toBe("blocked");
    const counted = createActivityAnalytics();
    counted.observe({ workflowId: "person-lookup", day: "2026-10-01", status: blockedOnChild, lifecycleState: "queued", durationMs: null });
    counted.observe({ workflowId: "person-lookup", day: "2026-10-01", status: "partial", lifecycleState: "terminal", durationMs: null });
    expect(counted.outcomeSplit()).toEqual({ done: 0, failed: 0, attention: 1 });
    counted.observe({ workflowId: "person-lookup", day: "2026-10-01", status: "interrupted", lifecycleState: "terminal", durationMs: null });
    expect(counted.outcomeSplit()).toEqual({ done: 0, failed: 0, attention: 2 });
    expect(counted.workflow("person-lookup").outcomes).toEqual({ done: 0, failed: 0, attention: 2 });
    expect(counted.workflow("person-lookup").days).toEqual([expect.objectContaining({ day: "2026-10-01", runs: 3, outcomes: { done: 0, failed: 0, attention: 2 } })]);
    expect(counted.days()).toEqual([expect.objectContaining({ day: "2026-10-01", runs: 3, outcomes: { done: 0, failed: 0, attention: 2 } })]);
  });
  it("keeps unregistered failure steps unavailable even when old log spans name them", async () => {
    const f = await fixture();
    const failed = (seed: number, nodeId?: string) => {
      const failure = failureRecordOf({ seed, code: "FIXTURE_FAILURE" });
      return f.add(seed, { workflow: "retired-workflow", lifecycle: { state: "terminal", outcome: "failed", endedAt: at, failureId: failure.failureId } }, failure.code, nodeId);
    };
    const latest = failed(70, "later-step");
    const recorded = failed(71, "recorded-step");
    const idOnly = failed(72);
    const pathOnly = failed(73);
    const codeOnly = failed(74);
    failed(75);
    const noNode = failed(76);
    f.publish();
    const taskPath = (traceId: string, nodeId: string) => `${traceId}/${nodeId}#1.1`;
    const appendSpan = (record: ReturnType<typeof failed>, eventSeed: number, span: { spanPath: string; name: string; endedAt: string; outcome: "failed" | "done" }) => {
      const identity = { workflow: record.envelope.workflow, pid: 1, runId: record.envelope.runId, attempt: 1, traceId: record.envelope.traceId, spanPath: span.spanPath };
      const events = [
        { t: "span.started" as const, kind: "task" as const, name: span.name, ts: "2026-10-01T07:00:00.000Z", ...identity },
        { t: "span.ended" as const, kind: "task" as const, outcome: span.outcome, ts: span.endedAt, ...identity },
      ];
      for (const [index, event] of events.entries()) {
        f.database.authority.timelineEvents.append(TimelineAppendSchema.parse({
          schemaVersion: 1, eventId: uuidOf(eventSeed + index), workflow: record.envelope.workflow,
          scope: { kind: "run", runId: record.envelope.runId }, occurredAt: event.ts, recordedAt: event.ts,
          retentionDate: "2026-10-01", source: { kind: "native" }, payload: { kind: "span", event },
        }));
      }
    };
    const earlyPath = taskPath(latest.envelope.traceId, "early-step");
    const laterPath = taskPath(latest.envelope.traceId, "later-step");
    appendSpan(latest, 9300, { spanPath: earlyPath, name: "Earlier step", endedAt: "2026-10-01T12:00:00.000Z", outcome: "failed" });
    appendSpan(latest, 9310, { spanPath: laterPath, name: "Later step", endedAt: "2026-10-01T08:00:00.000-07:00", outcome: "failed" });
    appendSpan(latest, 9320, { spanPath: taskPath(latest.envelope.traceId, "finished-step"), name: "Finished step", endedAt: "2026-10-01T16:00:00.000Z", outcome: "done" });
    appendSpan(recorded, 9330, { spanPath: taskPath(recorded.envelope.traceId, "recorded-step"), name: "Recorded step", endedAt: at, outcome: "failed" });
    appendSpan(idOnly, 9340, { spanPath: taskPath(idOnly.envelope.traceId, "id-only"), name: "id-only", endedAt: at, outcome: "failed" });
    const pathNamed = taskPath(pathOnly.envelope.traceId, "path-only");
    appendSpan(pathOnly, 9350, { spanPath: pathNamed, name: pathNamed, endedAt: at, outcome: "failed" });
    appendSpan(codeOnly, 9360, { spanPath: taskPath(codeOnly.envelope.traceId, "code-only"), name: "SESSION_LOST", endedAt: at, outcome: "failed" });
    appendSpan(noNode, 9370, { spanPath: "unscoped/step", name: "Recorded step", endedAt: at, outcome: "failed" });
    const report = queryActivitySummaries(f.database, { ...range, generatedAt: at }, {
      descriptors: { resolve: () => undefined },
      ledger: { foldActivityRange: () => ({ systems: [] }) },
    });
    const failedSplit = { done: 0, failed: 7, attention: 0 };
    const day = { day: "2026-10-01", runs: 7, outcomes: failedSplit };
    expect(report.outcomeSplit).toEqual(failedSplit);
    expect(report.days).toEqual([expect.objectContaining(day)]);
    expect(report.workflows).toEqual([expect.objectContaining({
      workflowId: "unavailable-workflow",
      outcomes: failedSplit,
      days: [expect.objectContaining(day)],
      failedAt: [
        { state: "unavailable", reason: "the failure record does not name a workflow node", runs: 5 },
        { state: "unavailable", reason: "the recorded workflow node has no registered step title", runs: 2 },
      ],
    })]);
  });
  it("keeps failure codes distinct per workflow and serves every retired workflow under the neutral ID", async () => {
    const f = await fixture();
    for (const [seed, workflow] of [[20, "person-lookup"], [21, "retired-workflow"], [22, "other-retired-workflow"]] as const) {
      const failure = failureRecordOf({ seed, code: "FIXTURE_FAILURE" });
      f.add(seed, { workflow, ...(workflow === "person-lookup" ? {} : { displayName: undefined }),
        lifecycle: { state: "terminal", outcome: "failed", endedAt: at, failureId: failure.failureId } }, "INTERNAL_FAILURE");
    }
    f.publish();
    const service = createActivityPopulationService({ ...f.input,
      descriptors: { resolve: workflow => workflow === "person-lookup" ? personLookupDescriptor : undefined } });
    const { report, population, snapshot } = service.read(range);
    expect(population.find(row => row.runId === uuidOf(20))?.title).toBe("Person 20");
    expect(population.find(row => row.runId === uuidOf(21))).toMatchObject({ title: "Unavailable workflow", workflowId: "unavailable-workflow" });
    const csv = service.exportSelected(range, snapshot.token).csv;
    const rows: string[][] = parse(csv, { relax_column_count: true, skip_empty_lines: true });
    expect(rows.find(row => row[0] === uuidOf(21))?.slice(1, 3)).toEqual(["unavailable-workflow", "Unavailable workflow"]);
    const labels = new Map([["person-lookup", "Person Lookup"], ["unavailable-workflow", "Unavailable workflow"]]);
    const workflowHeader = rows.findIndex(row => row[0] === "Workflow" && row[2] === "Label");
    const failureHeader = rows.findIndex(row => row[4] === "Workflow" && row[5] === "Label");
    expect(rows.slice(workflowHeader + 1, workflowHeader + 3).map(row => [row[0], row[2]])).toEqual([...labels]);
    expect(rows.slice(failureHeader + 1, failureHeader + 3).map(row => [row[4], row[5]])).toEqual([...labels]);
    expect(report.failures.map(({ sample, ...failure }) => ({ ...failure, sample: sample.toSorted() }))).toEqual([
      { workflowId: "person-lookup", code: "INTERNAL_FAILURE", sentence: "Relay could not complete this request. Try again.", runs: 1, transient: 0,
        sample: [uuidOf(20)], registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "search" } },
      { workflowId: "unavailable-workflow", code: "INTERNAL_FAILURE", sentence: "Relay could not complete this request. Try again.", runs: 2, transient: 0,
        sample: [uuidOf(21), uuidOf(22)].toSorted(), registration: { state: "unregistered", reason: "Unavailable workflow" } },
    ]);
    expect(report.workflows.map(row => row.needsAttention)).toEqual([1, 2]);
    for (const served of [csv, JSON.stringify(report), JSON.stringify(population)]) expect(served).not.toMatch(/retired-workflow/u);
  });

  it("returns the interrupted run counted by Needs attention for the same selection", async () => {
    const f = await fixture();
    const run = f.add(61, { lifecycle: { state: "terminal", outcome: "interrupted", endedAt: at } });
    f.publish();
    const selected = f.service.read(range);
    const summary = projectActivityPopulation(selected);
    expect(selected.report.outcomeSplit.attention).toBe(1);
    expect(summary.outstanding).toBe(1);
    expect(summary.workflows).toEqual([expect.objectContaining({ id: "person-lookup", outstanding: 1 })]);
    const browse = f.service.readSelected(range, selected.snapshot.token, { metric: "outstanding", workflow: "person-lookup", page: 0 }).browse;
    expect(browse).toMatchObject({ total: 1, totalMatches: 1, rows: [{ runId: run.envelope.runId, status: "interrupted" }] });
  });

  it("retains only the requested page without normalizing blank searches", async () => {
    const f = await fixture();
    for (let seed = 1; seed <= 42; seed++) f.add(seed);
    f.publish();
    const { population, snapshot } = f.service.read(range);
    const members = new Set<unknown>(population);
    const lower = vi.spyOn(String.prototype, "toLocaleLowerCase");
    const push = Array.prototype.push;
    let retained = 0;
    try {
      Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
        for (const item of items) if (members.has(item)) retained++;
        return push.apply(this, items);
      };
      const page = f.service.readSelected(range, snapshot.token, { metric: "outstanding", query: "  ", page: 1, run: uuidOf(1) }).browse;
      expect(lower).not.toHaveBeenCalled();
      expect(retained).toBe(20);
      expect(page).toMatchObject({ total: 42, totalMatches: 42, rows: population.slice(20, 40), run: { runId: uuidOf(1) } });
    } finally {
      Array.prototype.push = push;
      lower.mockRestore();
    }
    const sort = { column: "duration", direction: "descending" };
    const sorted = f.service.readSelected(range, snapshot.token, { metric: "outstanding", page: 0, sort }).browse;
    expect(sorted?.rows.map(row => row.runId)).toEqual(Array.from({ length: 20 }, (_, index) => uuidOf(index + 1)));
  });

  it("pages the full range and browses exact metrics, search, sorting and selected run membership", async () => {
    const f = await fixture();
    for (let seed = 1; seed <= 506; seed++) f.add(seed);
    f.add(507, { lifecycle: done(1000), displayName: "Zebra 10" });
    f.add(508, { lifecycle: done(2000), displayName: "Zebra 2" });
    f.add(509, { lifecycle: done(-1), displayName: "Zebra 1" });
    f.add(510, { lifecycle: { state: "terminal", outcome: "interrupted", endedAt: at } });
    f.publish();
    const selected = f.service.read(range);
    expect(selected.population).toHaveLength(510);
    expect(selected.report.statuses.find(row => row.status === "queued")?.sample.length).toBeLessThan(506);
    const outstanding = f.service.readSelected(range, selected.snapshot.token, { metric: "outstanding", page: 25 }).browse;
    expect(outstanding).toMatchObject({ total: 507, totalMatches: 507, start: 500 });
    expect(outstanding?.rows).toHaveLength(7);
    expect(outstanding?.rows).toContainEqual(expect.objectContaining({ runId: uuidOf(510), status: "interrupted" }));
    const request = { metric: "completed", page: 0, query: "  ZEBRA  ", sort: { column: "name", direction: "ascending" }, run: uuidOf(508) };
    const browse = f.service.readSelected(range, selected.snapshot.token, request).browse;
    expect(browse?.rows.map(row => row.title)).toEqual(["Zebra 1", "Zebra 2", "Zebra 10"]);
    expect(browse?.run?.runId).toBe(uuidOf(508));
    expect(browse?.identity).toMatchObject({ ...range, token: selected.snapshot.token, browse: request });
    const assertDurationOrder = () => {
      const descending = f.service.readSelected(range, selected.snapshot.token, { metric: "completed", page: 0, sort: { column: "duration", direction: "descending" } }).browse;
      expect(descending?.rows.map(row => row.durationMs)).toEqual([2000, 1000, null]);
      const ascending = f.service.readSelected(range, selected.snapshot.token, { metric: "completed", page: 0, sort: { column: "duration", direction: "ascending" } }).browse;
      expect(ascending?.rows.map(row => row.durationMs)).toEqual([1000, 2000, null]);
      expect(ascending?.identity.digest).not.toBe(descending?.identity.digest);
    };
    assertDurationOrder();
    expect(f.service.readSelected(range, selected.snapshot.token, { metric: "completed", page: 0, query: `zebra ${uuidOf(508)}` }).browse?.rows).toHaveLength(1);
    for (const invalid of [{ metric: "outstanding", page: 26 }, { metric: "completed", page: 0, run: uuidOf(1) }, { metric: "completed", page: 0, workflow: "absent" }, { metric: "completed", page: -1 }, { metric: "completed", page: 0, query: 1 }, { metric: "other", page: 0 }]) expect(() => f.service.readSelected(range, selected.snapshot.token, invalid)).toThrow(ActivityPopulationError);
    expect(f.service.readSelected(range, selected.snapshot.token, { metric: "failed", page: 0 }).browse?.total).toBe(0);
  });

  it("exports the exact complete snapshot and refuses population-only rename with unchanged aggregates", async () => {
    const f = await fixture(); const record = f.add(1, { displayName: "=Formula" }); f.publish();
    const selected = f.service.read(range);
    const exported = f.service.exportSelected(range, selected.snapshot.token);
    expect(exported.selection).toEqual(selected);
    expect(exported.csv).toContain("'=Formula");
    const rows: string[][] = parse(exported.csv, { relax_column_count: true, skip_empty_lines: true });
    expect(rows.some(row => row[0] === record.envelope.runId && row[2] === "'=Formula")).toBe(true);
    const changed = runRecordColumns({ ...record, displayName: "Renamed" });
    f.raw.prepare("UPDATE runs SET lifecycle_json=? WHERE id=?").run(changed.lifecycle_json, record.envelope.runId);
    f.publish();
    const current = f.service.read(range);
    expect(current.report).toEqual(selected.report);
    expect(current.snapshot.populationDigest).not.toBe(selected.snapshot.populationDigest);
    expect(() => f.service.exportSelected(range, selected.snapshot.token)).toThrow("The Analytics results changed. Select the period again.");
  });

  it("keeps summary, workflow, population and export readback counts bound to verified receipts", async () => {
    const f = await fixture();
    for (let seed = 1; seed <= 4; seed++) f.add(seed, { lifecycle: done(1000) });
    const partial = RunEvidenceReceiptSchema.parse({ ...cleanReceiptOf({ seed: 4 }), confidence: "partial", result: "partial" });
    for (const receipt of [cleanReceiptOf({ seed: 1 }), receiptWithWarningsOf({ seed: 2, summaries: ["Synthetic warning"] }), partial]) {
      f.raw.prepare("INSERT INTO run_receipts(id,run_id,settlement_version,workflow,attempt,result,confidence,failure_id,payload_json,created_at) VALUES(?,?,(SELECT settlement_version FROM run_results WHERE run_id=?),?,?,?,?,NULL,?,?)")
        .run(receipt.receiptId, receipt.runId, receipt.runId, receipt.workflowId, receipt.attempt, receipt.result, receipt.confidence, canonicalJsonStringify(receipt), receipt.generatedAt);
    }
    f.publish();
    const selected = f.service.read(range);
    expect(selected.population.map(row => [row.readback, row.receiptResult, row.warningCount])).toEqual([[true, "verified-done", 0], [false, "done-with-warnings", 1], [null, null, null], [false, "partial", 0]]);
    const completion = { readBack: 1, warnings: 1, warningsUnknown: 2 };
    expect(selected.report.completion).toEqual(completion);
    expect(selected.report.workflows).toHaveLength(1);
    expect(selected.report.workflows[0]?.completion).toEqual(completion);
    expect(selected.report.completion.readBack).toBe(selected.population.filter(row => row.status === "done" && row.readback === true).length);
    const exported = f.service.exportSelected(range, selected.snapshot.token);
    expect(exported.selection).toEqual(selected);
    const rows: string[][] = parse(exported.csv, { relax_column_count: true, skip_empty_lines: true });
    expect(rows.find(row => row[0] === "Read back or operator-confirmed")).toEqual(["Read back or operator-confirmed", "1"]);
    expect(rows.find(row => row[0] === "Warnings")).toEqual(["Warnings", "1"]);
    expect(rows.find(row => row[0] === "Warnings unread")).toEqual(["Warnings unread", "2"]);
    expect(rows.find(row => row[0] === "person-lookup")?.slice(4, 8)).toEqual(["4", "1", "1", "2"]);
    expect(rows.filter(row => selected.population.some(run => run.runId === row[0])).map(row => [row[0], row[8], row[11], row[12]])).toEqual([
      [uuidOf(1), "true", "verified-done", "0"], [uuidOf(2), "false", "done-with-warnings", "1"],
      [uuidOf(3), "Unavailable", "Unavailable", "Unavailable"], [uuidOf(4), "false", "partial", "0"],
    ]);
  });

  it.each(["operator-confirmed", "partial"] as const)("counts warning-free operator confirmations with %s receipts in the combined completion bucket", async result => {
    const f = await fixture();
    f.add(1, { lifecycle: done(1000) });
    const receipt = RunEvidenceReceiptSchema.parse({ ...cleanReceiptOf({ seed: 1 }),
      confidence: result === "partial" ? "unknown" : "partial", result, actions: [{
        id: uuidOf(7001), taskId: "ucpath/submit-write-fixture", kind: "commit", writeState: "operator-confirmed", occurredAt: HISTORY_NOW,
        proved: { system: "ucpath", idempotencyKeyDigest: "a".repeat(64), completion: "receipt", proofSource: "operator-attestation", recordedAt: HISTORY_NOW,
          values: [{ key: "record", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "Synthetic record" }] },
      }],
    });
    f.raw.prepare(`INSERT INTO run_receipts(id,run_id,settlement_version,workflow,attempt,result,confidence,failure_id,payload_json,created_at)
      VALUES(?,?,(SELECT settlement_version FROM run_results WHERE run_id=?),?,?,?,?,NULL,?,?)`)
      .run(receipt.receiptId, receipt.runId, receipt.runId, receipt.workflowId, receipt.attempt, receipt.result, receipt.confidence, canonicalJsonStringify(receipt), receipt.generatedAt);
    f.publish();
    const selected = f.service.read(range);
    expect(selected.report.completion).toEqual({ readBack: 1, warnings: 0, warningsUnknown: 0 });
    expect(selected.report.workflows[0]?.completion).toEqual(selected.report.completion);
    expect(selected.population[0]).toMatchObject({ readback: false, receiptResult: result, warningCount: 0 });
    expect(f.service.exportSelected(range, selected.snapshot.token).csv).toContain("Read back or operator-confirmed,1");
  });

  it("keeps independently confirmed production and test transactions separate from runs", async () => {
    const f = await historyWorld(); cleanup.push(async () => await f.dispose());
    f.commit(1, { confirmedAt: HISTORY_NOW, instance: "prod" });
    f.commit(2, { confirmedAt: HISTORY_NOW, instance: "test" });
    const service = createActivityPopulationService({ database: f.database, clock: historyClock, descriptors: { resolve: () => undefined }, ledger: f.history });
    const { value: selected, statements } = traceSqliteStatements(() => service.read({ from: "2026-09-09", to: "2026-09-09" }));
    expect(selected.report.ledger.systems).toEqual([{ system: "ucpath", entries: 2, prod: 1, test: 1 }]);
    expect(selected.population).toHaveLength(0);
    expect(statements.some(({ sql }) => /FROM write_intents\b/iu.test(sql))).toBe(true);
    expect(statements.map(({ sql }) => sql).join("\n")).not.toMatch(/\btimeline_events\b/iu);
    expect(service.exportSelected({ from: "2026-09-09", to: "2026-09-09" }, selected.snapshot.token).csv).toContain("ucpath,2,1,1");
  });

  it("refuses tampering, range/source/generation changes, expiry and process recreation", async () => {
    const f = await fixture(); f.add(1); f.publish();
    const selected = f.service.read(range);
    for (const token of [undefined, null, `${selected.snapshot.token}x`, selected.report.snapshot.token]) expect(() => f.service.readSelected(range, token)).toThrow(expect.objectContaining({ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" }));
    expect(() => f.service.readSelected({ ...range, to: "2026-10-02" }, selected.snapshot.token)).toThrow(expect.objectContaining({ code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH" }));
    expect(() => f.service.read({ from: "bad", to: range.to })).toThrow(ActivityPopulationError);
    expect(() => createActivityPopulationService(f.input).exportSelected(range, selected.snapshot.token)).toThrow(expect.objectContaining({ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" }));
    const spy = vi.spyOn(f.database.backup, "getSourceDatabaseIdentity").mockReturnValue("b".repeat(64));
    expect(() => f.service.readSelected(range, selected.snapshot.token)).toThrow(expect.objectContaining({ code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH" })); spy.mockRestore();
    f.database.authority.runs.enqueue(runRecordOf({ seed: 2, enqueuedAt: at, dryRun: true }));
    expect(() => f.service.readSelected(range, selected.snapshot.token)).toThrow(expect.objectContaining({ code: "ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH" }));
    const fresh = f.service.read(range); f.clock.advanceWall(15 * 60_000);
    expect(() => f.service.exportSelected(range, fresh.snapshot.token)).toThrow(expect.objectContaining({ code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" }));
  });
});
