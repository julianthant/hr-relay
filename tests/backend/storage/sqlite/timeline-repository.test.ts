import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { createRunStateFacts } from "../../../../src/backend/storage/sqlite/run-state-facts.js";
import { createTimelineRepository, timelineEventFromRow, type LogPruning } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { timelineCheckpointReference, type TimelineAppend } from "../../../../src/models/events/timeline.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { failure,foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-run-seeds.js";
import { runViewSource } from "../../../support/helpers/backend/run-view-source.js";
import { authorityFake } from "../../../support/helpers/backend/dashboard-authority.js";
import { inMemoryRunReaderFake } from "../../../support/helpers/canonical-run-reader.js";
import { startColdModel, runEvidence, readModelChanges } from "../../../../src/backend/storage/sqlite/read-model/model-entities.js";
import { queueModelInputs } from "../../../../src/backend/runs/projections/read-model/queue-view.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { replayPresentation, RunReplayResultError } from "../../../../src/backend/runs/projections/run-state-presentation.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { HASH_A, HASH_B } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { dropGuardTriggers } from "../../../support/fixtures/storage/raw-authority-writer.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

function fixture() {
  const database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  for (const migration of SQLITE_MIGRATIONS) for (const statement of migration.statements) database.exec(statement);
  const published: LogPruning[] = [];
  const repository = createTimelineRepository({ database, assertOwner: () => {}, read: work => work(), publishPrune: pruning => { published.push(pruning); },
    mutate: work => { database.exec("BEGIN IMMEDIATE"); try { const result = work(); database.exec("COMMIT"); return result.result; }
      catch (error) { database.exec("ROLLBACK"); throw error; } } });
  const clock = manualClock(new Date("2026-01-01T12:00:00.000Z"));
  return { database, repository, clock, published };
}

it("hands a prune to the log writer and leaves run evidence in state", () => {
  const f = fixture();
  try {
    const writer = createTimelineEmitter({ repository: f.repository, clock: f.clock, pid: 123 });
    writer.emit({ t: "gate.opened", ts: f.clock.now().toISOString(), workflow: "person-lookup", runId: randomUUID(), attempt: 1,
      traceId: "pl-120000-0001", spanPath: "pl-120000-0001/gate", parentSpanPath: "pl-120000-0001", gate: "approval" });
    const before = f.repository.page({});
    assert.equal(before.length, 1);
    assert.equal(before[0]?.payload.kind, "span");
    f.repository.pruneLogs({ timelineBefore: "2026-03-01", debugBefore: "2026-03-01" });
    assert.deepEqual(f.published, [{ timelineBefore: "2026-03-01", debugBefore: "2026-03-01" }]);
    assert.deepEqual(f.repository.page({}), before);
  } finally { f.database.close(); }
});

it("keeps the lifecycle command's failed completion as evidence and logs its claim, through a log prune", async () => {
  const f = await foundationFixture();
  try {
    const logs = captureLogs(f.db);
    assert.ok(f.run.lifecycle.state === "running");
    const workerId = f.run.lifecycle.workerId;
    assert.equal(f.db.authority.runs.requeue({ runId: f.run.envelope.runId, expectedVersion: f.run.version,
      claim: { workerId, claimGeneration: f.run.claimGeneration }, cause: "recovery", now: f.clock.now().toISOString() }).state, "applied");
    const service = testRunService(f.db, f.clock);
    const runtime = f.db.authority.runtimeConfig.get(); assert.ok(runtime);
    const slot = f.db.authority.workerSlots.get(workerId); assert.ok(slot);
    assert.equal(service.claimNext({ commandId: randomUUID(), workflow: f.run.envelope.workflow, workerId,
      runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
        settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } }).state, "applied");
    let current = f.db.authority.runs.get(f.run.envelope.runId); assert.ok(current);
    assert.ok(current.lifecycle.state === "claimed");
    const claim = { workerId, claimGeneration: current.claimGeneration }, now = f.clock.now().toISOString();
    const validating = f.db.authority.runs.transition({ runId: current.envelope.runId, expectedVersion: current.version,
      claim, lifecycle: { state: "validating", workerId, claimedAt: now, heartbeatAt: now }, now });
    assert.equal(validating.state, "applied"); if (validating.state !== "applied") throw new Error("validation refused");
    const running = f.db.authority.runs.transition({ runId: current.envelope.runId, expectedVersion: validating.run.version,
      claim, lifecycle: { state: "running", workerId, claimedAt: now, heartbeatAt: now, currentNodeId: "searching" }, now });
    assert.equal(running.state, "applied"); if (running.state !== "applied") throw new Error("running refused");
    current = running.run;
    const record = failure();
    const generation = f.db.getMeta().authorityGeneration;
    assert.equal(service.terminalize({ kind: "failure", commandId: randomUUID(), terminal: { failure: record,
      authorization: { kind: "failed", runId: current.envelope.runId, workflowId: current.envelope.workflow,
        attempt: current.envelope.attempt, descriptorVersion: current.envelope.descriptorVersion,
        contractFingerprint: current.envelope.contractFingerprint, expectedVersion: current.version,
        claim, authorizedAt: now, failureId: record.failureId } } }, personLookupDescriptor).state, "applied");
    assert.equal(f.db.getMeta().authorityGeneration, generation + 1);
    const spans = (rows: readonly Pick<TimelineAppend, "payload">[]) => rows.flatMap(row => row.payload.kind === "span" ? [row.payload.event.t] : []);
    const before = f.db.authority.timelineEvents.page({ runId: current.envelope.runId });
    assert.deepEqual(spans(before), ["span.ended"]);
    assert.deepEqual(spans(logs.timeline()), ["run.claimed", "span.ended"]);
    assert.equal(before[0]?.eventId, logs.timeline().at(-1)?.eventId);
    f.db.authority.timelineEvents.pruneLogs({ timelineBefore: "2027-01-01" });
    assert.deepEqual(logs.prunes(), [{ kind: "prune", timelineBefore: "2027-01-01" }]);
    assert.deepEqual(f.db.authority.timelineEvents.page({ runId: current.envelope.runId }), before);
  } finally { await f.dispose(); }
});

it("finds a worker's last claim by index seek, including for a worker with no claim", () => {
  const { database } = fixture();
  const prepared: string[] = [];
  const prepare = database.prepare.bind(database);
  database.prepare = (sql: string) => { prepared.push(sql); return prepare(sql); };
  assert.equal(createRunStateFacts(database).lastClaim("person-lookup-worker-1"), undefined);
  const sql = prepared.find(text => text.includes("kind='claimed'"));
  assert(sql);
  const plan = JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${sql}`).all("person-lookup-worker-1"));
  assert.match(plan, /SEARCH run_state_facts USING INDEX run_state_facts_worker_idx/u);
  assert.doesNotMatch(plan, /SCAN run_state_facts/u);
});

function replayAppend(run: ReturnType<typeof runRecordOf>, nodeId: string) {
  const { envelope, claimGeneration, createdAt } = run;
  const checkpoint = RunCheckpointRecordSchema.parse({ workflowId: envelope.workflow, itemId: envelope.itemId, nodeId,
    attempt: 1, claimGeneration: 1, runId: uuidOf(903), output: { schemaHash: HASH_B, value: {} },
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
    implFingerprint: HASH_A, provenance: [], writtenAt: createdAt });
  return {
    schemaVersion: 1, eventId: lifecycleCommandId("timeline-checkpoint-replayed", { runId: envelope.runId, nodeId, claimGeneration }),
    workflow: envelope.workflow, scope: { kind: "run", runId: envelope.runId }, occurredAt: createdAt, recordedAt: createdAt,
    retentionDate: createdAt.slice(0, 10), source: { kind: "native" }, payload: { kind: "checkpoint-replayed",
      runId: envelope.runId, workflow: envelope.workflow, attempt: envelope.attempt, claimGeneration, checkpoint: timelineCheckpointReference(checkpoint) },
  };
}

it("refreshes held Queue replay evidence and contains an unreadable replay beside a healthy run", () => {
  const f = fixture();
  try {
    const healthy = runRecordOf({ seed: 901, attempt: 2, claimGeneration: 1 });
    const corrupt = runRecordOf({ seed: 902, attempt: 2, claimGeneration: 1 });
    const { database, readTable } = runViewSource([healthy, corrupt]);
    const first = replayAppend(healthy, "read"), second = replayAppend(healthy, "check"), bad = replayAppend(corrupt, "read");
    const { runId } = healthy.envelope;
    for (const event of [first, bad]) assert.equal(f.repository.append(event).state, "inserted");
    const writer = createTimelineEmitter({ repository: f.repository, clock: f.clock, pid: 123 });
    writer.emit({ t: "gate.opened", ts: f.clock.now().toISOString(), workflow: "person-lookup", runId, attempt: 2,
      traceId: "pl-120000-0001", spanPath: "pl-120000-0001/gate", parentSpanPath: "pl-120000-0001", gate: "approval" });
    dropGuardTriggers(f.database);
    f.database.prepare("UPDATE run_evidence SET payload_json='{}' WHERE id=? OR (run_id=? AND kind='gate.opened')").run(bad.eventId, runId);
    const reads: unknown[] = [];
    Object.assign(database.authority.timelineEvents, { page(input: Parameters<typeof f.repository.page>[0]) {
      reads.push(input);
      readTable("run_evidence");
      return f.repository.page(input);
    } });
    const model = startColdModel(database);
    for (const run of [healthy, corrupt]) model.runs.set(run.envelope.runId, runEvidence(database.authority, run, database));
    const reader = { ...inMemoryRunReaderFake({ records: new Map(), deleted: new Map(), generation: 0 }),
      summaries: { ...composeQueueSummaries(database), activity: () => { throw new Error("unexpected activity read"); } } };
    const queue = queueModelInputs(model, reader, authorityFake(database.authority.runStateFacts)).authority;
    assert.equal(queue.readReplayEvent?.(first.eventId, runId)?.eventId, first.eventId);
    assert.equal(queue.readReplayEvent?.(second.eventId, runId), undefined);
    assert.throws(() => replayPresentation(corrupt, queue, () => [])("read"), RunReplayResultError);
    assert.equal(reads.length, 2);
    assert.equal(f.repository.append(second).state, "inserted");
    const change = readModelChanges(database, model, [{ table: "run_evidence", op: "insert", seq: 1, rowKey: [second.eventId], keys: [`run:${runId}`] }]);
    assert.deepEqual([...change.changed.keys()], [runId]);
    assert.equal(queue.readReplayEvent?.(second.eventId, runId)?.eventId, second.eventId);
    assert.equal(queue.readReplayEvent?.(first.eventId, runId)?.eventId, first.eventId);
    assert.equal(reads.length, 3);
    assert.deepEqual(reads, [healthy, corrupt, healthy].map(run => ({ runId: run.envelope.runId, after: 0, limit: 1000, replayOnly: true })));
  } finally {
    f.database.close();
  }
});

it("keeps observed keys and values out of invalid timeline diagnostics", () => {
  const f = fixture();
  try {
    const writer = createTimelineEmitter({ repository: f.repository, clock: f.clock, pid: 123 });
    writer.emit({ t: "gate.opened", ts: f.clock.now().toISOString(), workflow: "person-lookup", runId: randomUUID(), attempt: 1,
      traceId: "pl-120000-0001", spanPath: "pl-120000-0001/gate", parentSpanPath: "pl-120000-0001", gate: "approval" });
    dropGuardTriggers(f.database);
    f.database.prepare("UPDATE run_evidence SET payload_json=json_set(payload_json,'$.payload.event.synthetic_key','synthetic_value')").run();
    const row = f.database.prepare("SELECT * FROM run_evidence").get();
    assert.throws(() => timelineEventFromRow(row), (error: unknown) => error instanceof Error
      && error.message.includes("strict span schema") && !error.message.includes("synthetic_key") && !error.message.includes("synthetic_value"));
  } finally {
    f.database.close();
  }
});

it("rejects a changed mirrored timeline column on read", () => {
  const f = fixture();
  try {
    const event = replayAppend(runRecordOf({ seed: 904, attempt: 2, claimGeneration: 1 }), "read");
    assert.equal(f.repository.append(event).state, "inserted");
    dropGuardTriggers(f.database);
    f.database.prepare("UPDATE run_evidence SET recorded_at=? WHERE id=?").run("2026-01-02T12:00:00.000Z", event.eventId);
    assert.throws(() => f.repository.page({ runId: event.scope.runId }), /timeline-event-column-mismatch/u);
  } finally {
    f.database.close();
  }
});
