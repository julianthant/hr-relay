import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { afterAll, afterEach, it } from "vitest";
import { createOperatorRunDetail, detailDescriptors } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createRunReadLaneReader } from "../../../../../src/backend/runs/queries/item-attempt-history.js";
import { buildRunDetail, buildRunSection } from "../../../../../src/backend/runs/queries/run-detail.js";
import { buildOcrReviewSection } from "../../../../../src/backend/runs/queries/ocr-review.js";
import { LanePanelSchema } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { runDetailView } from "../../../../../src/backend/runs/projections/read-model/run-detail-view.js";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../../src/backend/storage/sqlite/authority-change-log.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import type { RunView } from "../../../../../src/backend/storage/sqlite/read-model/run-views.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { FingerprintSchema } from "../../../../../src/rules/identity/ids.js";
import type { Clock } from "../../../../../src/rules/time/clock.js";
import { uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { openHarnessLogs } from "../../../../support/helpers/backend/http-route-logs.js";
import { createOnboardingRunWorld } from "../../../../support/helpers/backend/onboarding-run-world.js";
import { createOcrReviewWorld } from "../../../../support/helpers/backend/ocr-review-world.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";
import { z } from "zod";

const onboarding = createOnboardingRunWorld();
const ocr = createOcrReviewWorld();
afterAll(onboarding.close);
afterEach(onboarding.cleanup);
afterEach(ocr.cleanup);

function detailDeps(database: AuthorityDatabase, stateRoot: string, clock: Clock, timeline = database.authority.timelineEvents) {
  const reader = createRunReadLaneReader(database);
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), descriptors: detailDescriptors,
    ledger: createTransactionHistory(database.authority) });
  projection.rebuildFromTimeline();
  return createOperatorRunDetail({ database, stateRoot, projection, timeline, runReader: reader,
    canonical: { database, reader, descriptors: detailDescriptors } });
}

function renderScope() {
  const calls = new Set<string>(), tables = new Set<string>();
  let active = false;
  function guarded<T extends object>(source: T, path = "deps"): T {
    return new Proxy({ ...source }, { get(_target, key) {
      const value: unknown = Reflect.get(source, key, source);
      const name = `${path}.${String(key)}`;
      if (typeof value === "object" && value !== null) return guarded(value, name);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        assert.ok(active, `unobserved read through ${name}`);
        calls.add(name);
        const result: unknown = Reflect.apply(value, source, args);
        return result;
      };
    } });
  }
  function observe<T>(read: () => T) {
    active = true;
    try { return read(); } finally { active = false; }
  }
  return { guarded, observe, calls, tables, active: () => active };
}

async function pin(database: AuthorityDatabase, id: string, runView: RunView, scope = renderScope()) {
  let only: ChangeEntry["table"] | undefined;
  const changes = { ...database.changes, observeReads<T>(record: (table: string) => void, read: () => T) {
    return database.changes.observeReads(table => {
      scope.tables.add(table);
      record(table);
    }, () => scope.observe(read));
  }, readChangePage(since: number) {
    const page = database.changes.readChangePage(since);
    return page.map(entry => only === undefined || entry.table === only ? entry : { ...entry, table: "run_requests" as const, keys: [] });
  } };
  const source = new Proxy(database, { get(target, key) {
    if (key === "changes") return changes;
    const value: unknown = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    return (...args: unknown[]): unknown => {
      const result: unknown = Reflect.apply(value, target, args);
      return result;
    };
  } });
  const host = createReadModel(request => replica.request(request));
  const through = runView.highWaterMark();
  const replica = createModelReplica({ database: source, history: source, emit: host.publish, runView: {
    ...runView, highWaterMark: () => through,
    render(input) {
      assert.ok(scope.active(), "panel renderer outside authority observation");
      return runView.render(input);
    },
  } });
  const key = `run-panel:${id}` as const;
  function current(table?: ChangeEntry["table"]): unknown {
    only = table;
    for (let index = 0; index < 50; index++) if (!replica.step()) break;
    const body = host.readModel.body(key);
    assert.ok(body);
    assert.equal(body.generation, 1);
    assert.equal(body.seq, database.changes.capturedChangeKey().changeLogSeq);
    return JSON.parse(body.body);
  }
  const opened = host.readModel.open(key, new AbortController().signal);
  current();
  await opened;
  return current;
}

async function pinnedPanel(database: AuthorityDatabase, id: string, deps: ReturnType<typeof detailDeps>, section: "failure" | "workbook-writes") {
  const scope = renderScope();
  const guarded = scope.guarded(deps);
  const view = runDetailView({ deps, update() {}, forRun: () => guarded }, buildRunDetail);
  const current = await pin(database, id, view, scope);
  const repositories = guarded.canonical?.database.authority;
  assert.ok(repositories);
  if (section === "failure") {
    assert.ok(scope.calls.has("deps.canonical.database.authority.runs.admission"));
    assert.ok(scope.tables.has("commands"));
    assert.throws(() => repositories.runs.admission(), /unobserved read through .*runs\.admission/);
  } else {
    assert.ok(scope.calls.has("deps.canonical.database.authority.workbooks.runOperations"));
    assert.ok(scope.tables.has("workbook_operations"));
    assert.throws(() => repositories.workbooks.runOperations(id), /unobserved read through .*workbooks\.runOperations/);
  }
  return (table?: ChangeEntry["table"]) => {
    const reply = z.object({ state: z.literal("served"), body: z.string() }).parse(current(table));
    return LanePanelSchema.parse(JSON.parse(reply.body));
  };
}

async function failedPeer(fingerprint: boolean) {
  const f = await trustWorld();
  try {
    const original = f.create(701);
    const failed = f.fail(original, 702);
    const other = f.create(703);
    const deps = detailDeps(f.database, f.profile.stateRoot, f.world.clock);
    const panel = await pinnedPanel(f.database, failed.envelope.runId, { ...deps, trust: f.receipts }, "failure");
    const failure = (table?: ChangeEntry["table"]) => {
      const section = panel(table).sections.find(row => row.section === "failure");
      assert.ok(section?.section === "failure" && section.payload.state === "available");
      return section.payload.value;
    };
    assert.equal(failure().sameFingerprintSeen, 1);
    if (fingerprint) {
      f.fail(other, 704);
      assert.equal(failure("run_failures").sameFingerprintSeen, 2);
      return;
    }
    assert.equal(failure().retry?.key, "retry-failed-step");
    const runs = f.database.authority.runs;
    runs.enqueue(RunRecordSchema.parse({ ...original, runNumber: runs.nextWorkflowRunNumber(original.envelope.workflow), envelope: {
      ...original.envelope, runId: uuidOf(705), traceId: "pl-170000-0705", attempt: original.envelope.attempt + 1,
    } }));
    assert.equal(failure("runs").retry, undefined);
  } finally { await f.dispose(); }
}

async function workbookEdit() {
  const f = await onboarding.fixture();
  const run = f.park(f.start());
  const panel = await pinnedPanel(f.database, run.envelope.runId, detailDeps(f.database, f.stateRoot, f.clock), "workbook-writes");
  const choice = () => {
    const section = panel().sections.find(row => row.section === "workbook-writes");
    assert.ok(section?.section === "workbook-writes");
    return section.payload.referenceChoices?.[0]?.resolution;
  };
  const before = choice();
  assert.ok(before?.state === "available");
  assert.equal(before.candidates.length, 2);
  const command = f.choice(run);
  f.edit(book => { book.sheets[0].rows[1].cells[0].value = "other@example.test"; });
  assert.deepEqual(choice(), { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] });
  assert.ok(f.library.read(f.id).version > before.target.workbookVersion);
  assert.equal(f.kernel.execute(command).state, "rejected");
}

it.each([
  ["same fingerprint in another tree", () => failedPeer(true)],
  ["active peer attempt", () => failedPeer(false)],
  ["workbook-only edit", workbookEdit],
] as const)("refreshes the pinned panel after a %s", async (_name, exercise) => { await exercise(); });

it("numbers a waiting and an answered roster row by the run's log", async () => {
  const f = await onboarding.fixture();
  const logs = openHarnessLogs(f.database, f.stateRoot);
  try {
    const started = f.start();
    const { timelineEvents } = f.database.authority;
    const { runId, traceId, attempt, workflow } = started.envelope;
    const at = f.clock.now().toISOString();
    timelineEvents.append({ schemaVersion: 1, eventId: randomUUID(), workflow, scope: { kind: "run", runId },
      occurredAt: at, recordedAt: at, retentionDate: at.slice(0, 10), source: { kind: "native" },
      payload: { kind: "note", note: { pid: 999, workflow, runId, traceId, spanPath: traceId, attempt, ts: at, level: "step", message: "Read the roster", fields: [] } } });
    const run = f.park(started);
    const { page, highWaterMark, withReadSnapshot } = logs.timelineLog;
    const deps = detailDeps(f.database, f.stateRoot, f.clock, { ...timelineEvents, page, highWaterMark, withReadSnapshot });
    const expectLogOrder = (state: string) => {
      const { section, payload } = buildRunSection(deps, runId, "workbook-writes");
      assert.ok(section === "workbook-writes");
      const choice = payload.referenceChoices?.[0];
      assert.equal(choice?.resolution.state, state);
      const logged = page({ runId }).find(record => record.eventId === choice.native.eventId);
      assert.ok(logged);
      assert.notEqual(logged.cursor, timelineEvents.get(logged.eventId)?.cursor);
      assert.equal(choice.native.order, logged.cursor);
    };
    expectLogOrder("available");
    assert.equal(f.kernel.execute(f.choice(run)).state, "applied");
    expectLogOrder("resolved");
  } finally { logs.close(); }
});

it("refreshes rendered OCR records from revision and approval keys independently", async () => {
  const f = await ocr.fixture({ record: true, release: true, pageCount: 2 });
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  const deps = { ...detailDeps(f.database, f.harness.authority.stateRoot, f.clock),
    canonical: { database: f.database, reader: f.canonical.lifecycle, descriptors: { resolve: f.resolve } } };
  const id = f.run.envelope.runId;
  const current = await pin(f.database, id, { highWaterMark: () => 0, render: () => ({
    detail: buildRunDetail(deps, id), section: buildOcrReviewSection(deps, id),
  }) });
  const review = (table?: ChangeEntry["table"]) => {
    const { detail, section } = z.object({ detail: RunDetailWireSchema, section: RunDetailSectionResponseSchema }).parse(current(table));
    assert.ok(section.section === "review" && section.payload.ocr);
    assert.equal(detail.ocrRecordCount, section.payload.ocr.revision.records.length);
    return section.payload.ocr;
  };
  const first = review();
  assert.equal(first.revision.records[1].discarded, false);
  assert.equal(f.canonical.kernel.execute(f.command("discard-ocr-record", 2, 1)).state, "applied");
  const discarded = review("ocr_review_revisions");
  assert.equal(discarded.revision.records[1].discarded, true);
  assert.equal(discarded.approvedSnapshots.length, 0);
  const addition = CommandRequestSchema.parse({ commandId: randomUUID(), requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    source: "dashboard", family: "ocr-review", type: "add-ocr-record", target: { runId: id, expectedRevision: 3 },
    payload: { pages: [{ pageKind: "emergency-contact", sourcePage: 2 }] } });
  assert.equal(f.canonical.kernel.execute(addition).state, "applied");
  assert.equal(review("ocr_review_revisions").revision.records.length, 3);
  const selected = first.revision.records[0].recordId;
  assert.equal(f.canonical.kernel.execute(f.approval([selected])).state, "applied");
  const approved = review("ocr_approved_snapshots");
  assert.deepEqual(approved.approvedSnapshots[0]?.selectedRecordIds, [selected]);
  assert.deepEqual(approved.editing, { state: "unavailable", reason: "approved" });
});

it("withdraws and restores Retry and its decision on admission hold and release at fixed log position", async () => {
  const f = await trustWorld();
  try {
    const failed = f.fail(f.create(711), 712);
    const deps = detailDeps(f.database, f.profile.stateRoot, f.world.clock);
    const panel = await pinnedPanel(f.database, failed.envelope.runId, { ...deps, trust: f.receipts }, "failure");
    const failure = () => {
      const section = panel("commands").sections.find(row => row.section === "failure");
      assert.ok(section?.section === "failure" && section.payload.state === "available");
      return section.payload.value;
    };
    const before = failure();
    assert.equal(before.retry?.key, "retry-failed-step");
    assert.deepEqual(before.decision?.options.map(option => option.id), ["retry"]);
    const commandId = uuidOf(713), runtimeGeneration = f.runtimeConfig.generation;
    const requestedAt = f.world.clock.now().toISOString();
    const request = { commandId, family: "application", type: "pause-all-and-quit", requestedBy: "local-operator",
      source: "dashboard", requestedAt, target: { runtimeGeneration }, payload: { confirmed: true, targets: [] } };
    f.database.withAuthorityTransaction(repositories => {
      repositories.commands.insert(request);
      repositories.commandAudits.insert({ auditId: uuidOf(714), request, completedAt: requestedAt,
        result: { state: "applied", commandId, affectedTargets: [{ family: "application", runtimeGeneration }] },
        versionChanges: [], affectedDependencyIds: [] });
    });
    const held = failure();
    assert.equal(held.retry, undefined);
    assert.deepEqual(held.decision?.options, []);
    f.database.authority.runs.releaseQuitAdmission({ commandId: uuidOf(715), runtimeGeneration, releases: commandId });
    const released = failure();
    assert.deepEqual(released.retry, before.retry);
    assert.deepEqual(released.decision, before.decision);
  } finally { await f.dispose(); }
});
