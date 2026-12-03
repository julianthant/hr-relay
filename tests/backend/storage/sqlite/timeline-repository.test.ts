import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { createRunStateFacts } from "../../../../src/backend/storage/sqlite/run-state-facts.js";
import { createTimelineRepository, type LogPruning } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import type { TimelineAppend } from "../../../../src/models/events/timeline.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { failure,foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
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
    assert.equal(service.terminalize({ kind: "failure", commandId: randomUUID(), terminal: { failure: record,
      authorization: { kind: "failed", runId: current.envelope.runId, workflowId: current.envelope.workflow,
        attempt: current.envelope.attempt, descriptorVersion: current.envelope.descriptorVersion,
        contractFingerprint: current.envelope.contractFingerprint, expectedVersion: current.version,
        claim, authorizedAt: now, failureId: record.failureId } } }, personLookupDescriptor).state, "applied");
    const spans = (rows: readonly Pick<TimelineAppend, "payload">[]) => rows.flatMap(row => row.payload.kind === "span" ? [row.payload.event.t] : []);
    const before = f.db.authority.timelineEvents.page({ runId: current.envelope.runId });
    assert.deepEqual(spans(before), ["span.ended"]);
    assert.deepEqual(spans(logs.timeline()), ["run.claimed", "span.ended"]);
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
