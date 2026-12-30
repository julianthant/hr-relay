import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { createEmergencyContactRetryWorld } from "../../../support/helpers/backend/emergency-contact-retry-world.js";
import { earlierSave } from "../../../support/helpers/write-fence-fixture.js";
import { createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { emergencyContactModule } from "../../../support/helpers/registered-workflows.js";
import type { QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";

const world = createEmergencyContactRetryWorld();
afterEach(world.cleanup);
afterAll(world.releaseTemplates);

function servedFilingMember(row: QueueSurfaceWire | undefined, memberId: string) {
  assert.ok(row?.surfaceKind === "operation" && row.recordMembers);
  const member = row.recordMembers.members.find(record => record.kind === "record" && record.target.runId === memberId);
  assert.ok(member?.kind === "record" && member.filing);
  return { row, filing: member.filing, siblings: row.recordMembers.members.filter(candidate => candidate !== member) };
}

describe("finished Emergency Contact filing failure", () => {
  beforeAll(() => world.prepareStartProfile());
  afterAll(() => world.releaseSources());

  it("keeps a batch Done with its original end time and no active Queue count while a filing retry is queued", async () => {
    const selectedStepKeys = emergencyContactModule.descriptor.timeline.map(({ key }) => key);
    const f = await world.startWithSteps({ selectedStepKeys }, { dryRun: false });
    const signal = new AbortController().signal;
    f.filing.next.unavailable = 1;
    for (let step = 0; f.current().lifecycle.state !== "terminal"; step++) {
      assert.ok(step < 12, "the retained filing failure must let the batch settle");
      await f.raw.step(f.parentRun, signal);
    }
    const root = f.current();
    assert.ok(root.lifecycle.state === "terminal" && root.lifecycle.outcome === "done");
    const filing = f.children().flatMap(member => f.database.authority.runs.listChildren(member.envelope.runId))
      .find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    assert.ok(filing?.envelope.parent);
    const filingId = filing.envelope.runId, memberId = filing.envelope.parent.runId;
    const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
      stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
      ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
    const detailDeps = createOperatorRunDetail({ database: f.database, projection, runReader: f.canonical.lifecycle,
      stateRoot: f.admission.stateRoot, canonical: { database: f.database, reader: f.canonical.lifecycle, descriptors: { resolve: f.resolve } } });
    const detail = (id: string) => buildRunDetail(detailDeps, id);
    projection.rebuildFromTimeline();
    const day = searchPartitionDay(new Date(root.envelope.enqueuedAt));
    const before = projection.buildDashboardDayWire(day);
    const original = servedFilingMember(before.queueSurfaces.find(surface => surface.runId === root.envelope.runId), memberId);
    assert.equal(original.row.status, "done");
    assert.equal(original.row.outcome?.label, "Done with a filing exception");
    assert.deepEqual(original.row.endedAt, { state: "present", value: root.lifecycle.endedAt });
    assert.equal(original.filing.saveLabel, "Saved");
    assert.equal(original.filing.state, "failed");
    assert.equal(original.filing.current.runId, filingId);
    assert.equal(original.filing.current.version, filing.version);
    assert.equal(detail(filingId).childRetry?.expectedVersion, filing.version);
    const rootDetail = detail(root.envelope.runId);
    assert.equal(rootDetail.childRetry, undefined);
    assert.equal(detail(memberId).childRetry, undefined);
    const receiptEvidence = f.database.authority.runResults.get(root.envelope.runId);
    assert.ok(receiptEvidence);

    f.clock.advanceWall(86_400_000);
    const command = f.runCommand("retry", filing);
    assert.equal(f.canonical.kernel.execute(command).state, "applied");
    assert.equal(f.canonical.kernel.execute(command).state, "already-applied");
    const replacement = f.database.authority.runs.listChildren(memberId).find(run => run.envelope.retryOf === filingId);
    assert.ok(replacement);
    const publications: string[] = [];
    const unlisten = projection.onChange(change => publications.push(change.kind));
    try { projection.refreshRun(replacement.envelope.runId); } finally { unlisten(); }
    assert.ok(publications.includes("snapshot"));
    const after = projection.buildDashboardDayWire(day);
    const updated = servedFilingMember(after.queueSurfaces.find(surface => surface.runId === root.envelope.runId), memberId);
    assert.equal(updated.row.status, "done");
    assert.equal(updated.row.rowRevision, original.row.rowRevision);
    assert.deepEqual(updated.row.endedAt, original.row.endedAt);
    assert.deepEqual(after.statusCounts, before.statusCounts);
    assert.equal(updated.filing.state, "retry-queued");
    assert.equal(updated.filing.current.runId, replacement.envelope.runId);
    assert.notEqual(updated.filing.current.partitionDay, day);
    assert.deepEqual(updated.siblings, original.siblings);
    assert.deepEqual(detail(root.envelope.runId).outcome, rootDetail.outcome);
    assert.deepEqual(f.database.authority.runResults.get(root.envelope.runId), receiptEvidence);
    const historical = detail(filingId);
    assert.equal(historical.childRetry, undefined);
    assert.equal(historical.filingAttempts?.currentRunId, replacement.envelope.runId);
    assert.deepEqual(historical.filingAttempts?.attempts.map(attempt => attempt.runId), [filingId, replacement.envelope.runId]);
    assert.equal(detail(replacement.envelope.runId).filingAttempts?.stopAllowed, true);
  });
});

it("serves a native admitted failed-member Retry and withdraws it after replacement", async () => {
  const f = await world.fixture();
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
  const failed = f.children().find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  const successful = f.children().find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  assert.ok(failed && successful);
  const before = canonicalJsonStringify(successful);
  const row = projection.queueSurface(failed.envelope.runId);
  const retry = row?.actions.find(action => action.key === "retry-member");
  assert.ok(retry?.kind === "command");
  assert.equal(retry.command, "retry");
  assert.equal(retry.expectedVersion, failed.version);
  assert.ok(retry.placement.includes("footer"));
  assert.ok(retry.placement.includes("group"));
  assert.ok(!projection.queueSurface(successful.envelope.runId)?.actions.some(action => action.key === "retry-member"));
  const command = { ...f.runCommand("retry", failed), target: { runId: failed.envelope.runId, expectedVersion: retry.expectedVersion } };
  assert.equal(f.canonical.kernel.execute(command).state, "applied");
  assert.equal(f.canonical.kernel.execute(command).state, "already-applied");
  assert.ok(!projection.queueSurface(failed.envelope.runId)?.actions.some(action => action.key === "retry-member"));
  assert.equal(canonicalJsonStringify(f.current(successful.envelope.runId)), before);
});

it("withdraws Queue Retry from a failed aggregate member when the earlier save ends unresolved", async () => {
  const f = await world.fixture();
  const original = f.children().find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.ok(original);
  earlierSave.park(f.database);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", original)).state, "applied");
  f.control.earlierWriteIntentId = earlierSave.writeIntentId;
  const { run, outcome } = await f.canonical.step(f.parentRun, new AbortController().signal);
  assert.ok(outcome.state === "failed");
  assert.equal(f.database.authority.failures.get(outcome.failureId)?.earlierWriteIntentId, earlierSave.writeIntentId);
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
  const retry = () => projection.queueSurface(run.envelope.runId)?.actions.some(action => action.key === "retry-member");
  assert.equal(retry(), true);
  earlierSave.end(f.database);
  assert.equal(retry(), false);
});

it("offers no Queue Retry for a failed aggregate member whose source run was deleted", async () => {
  const f = await world.fixture();
  const original = f.children().find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.ok(original);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", original)).state, "applied");
  f.control.earlierRunDeleted = true;
  const { run, outcome } = await f.canonical.step(f.parentRun, new AbortController().signal);
  assert.ok(outcome.state === "failed");
  assert.equal(f.database.authority.failures.get(outcome.failureId)?.code, "EARLIER_RUN_DELETED");
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
  const row = projection.queueSurface(run.envelope.runId);
  assert.ok(row);
  assert.ok(!row.actions.some(action => action.key === "retry-member"));
});

it("withholds member Retry after a committed Save followed by failure", async () => {
  const f = await world.fixture();
  const failed = f.children().find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.ok(failed);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", failed)).state, "applied");
  f.control.unknownAfterSave = false;
  f.control.failAfterSave = true;
  const executed = await f.canonical.step(f.parentRun, new AbortController().signal);
  assert.equal(executed.outcome.state, "failed");
  const target = f.current(executed.run.envelope.runId);
  const intents = f.database.authority.writeIntents.listByRun(target.envelope.runId);
  assert.deepEqual(intents.map(intent => intent.status), ["committed"]);
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
  const row = projection.queueSurface(target.envelope.runId);
  assert.ok(row);
  assert.ok(!row.actions.some(action => action.kind === "command" && action.command === "retry"));
  const before = canonicalJsonStringify(f.children());
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", target)).state, "rejected");
  assert.equal(canonicalJsonStringify(f.children()), before);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(target.envelope.runId), intents);
});

it("withholds member Retry after an UNKNOWN write", async () => {
  const f = await world.fixture();
  const failed = f.children().find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.ok(failed);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", failed)).state, "applied");
  f.control.unknownAfterSave = true;
  f.control.failAfterSave = false;
  const executed = await f.canonical.step(f.parentRun, new AbortController().signal);
  assert.equal(executed.outcome.state, "parked-write");
  const target = f.current(executed.run.envelope.runId);
  const intents = f.database.authority.writeIntents.listByRun(target.envelope.runId);
  assert.equal(target.envelope.workflow, "emergency-contact-member");
  assert.deepEqual(intents.map(intent => intent.status), ["parked"]);
  assert.ok(intents.every(intent => intent.status === "parked" && intent.runId === target.envelope.runId));
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
  const row = projection.queueSurface(target.envelope.runId);
  assert.ok(row);
  assert.ok(!row.actions.some(action => action.kind === "command" && action.command === "retry"));
  assert.ok(row.actions.some(action => action.kind === "command" && action.command === "cancel"));
  const before = canonicalJsonStringify(f.children());
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", target)).state, "rejected");
  assert.equal(canonicalJsonStringify(f.children()), before);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(target.envelope.runId), intents);
});
