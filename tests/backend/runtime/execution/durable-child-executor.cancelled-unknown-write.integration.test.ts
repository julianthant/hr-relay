import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { buildGateParkSection } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail-types.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { childWriteRecoveryFixture } from "../../../support/helpers/backend/child-write-recovery-fixture.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { stopSyntheticDatabaseWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { childWriteRecoveryRoot as root } from "../../../support/fixtures/child-execution-write-workflow.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const world = createRunExecutorTestWorld(profiles.create);
afterEach(world.cleanup);

type Fixture = Awaited<ReturnType<typeof childWriteRecoveryFixture>>;
type ParkedChild = {
  parked: NonNullable<ReturnType<Fixture["database"]["authority"]["runs"]["get"]>>;
  intent: NonNullable<ReturnType<Fixture["database"]["authority"]["writeIntents"]["get"]>>;
};

function childLogs(f: Fixture, runId: string) {
  const reader = createTrustRunReader(f.database, f.clock);
  const descriptors = {
    resolve: (workflowId: string) => {
      if (workflowId === writeFixtureDescriptor.id) return writeFixtureDescriptor;
      if (workflowId === root.descriptor.id) return root.descriptor;
      return undefined;
    },
  };
  const projection = createOperatorProjection({
    database: f.database, stateRoot: f.profile.stateRoot, clock: f.clock, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority),
    descriptors, reader,
  });
  const deps: RunDetailQueryDeps = {
    runReader: reader,
    timeline: f.database.authority.timelineEvents,
    stateRoot: f.profile.stateRoot,
    projection,
    authority: {
      getRun: id => f.database.authority.runs.get(id),
      getWriteIntent: id => f.database.authority.writeIntents.get(id),
      latestCheckpoint: () => undefined,
      listCheckpoints: () => [],
      listGateResults: () => [],
    },
    descriptors,
    canonical: { reader, database: f.database, descriptors },
  };
  return buildGateParkSection(deps, runId, "parked-write");
}

function runCommand(f: Fixture, type: "retry" | "cancel", run: ParkedChild["parked"]) {
  return f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type, source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: run.envelope.runId, expectedVersion: run.version } });
}

function assertRejected(result: ReturnType<typeof runCommand>) {
  assert.equal(result.state, "rejected");
  assert.ok(result.state === "rejected");
  assert.equal(result.code, "invalid-state");
}

function assertAnswerable(f: Fixture, runId: string) {
  const section = childLogs(f, runId);
  assert.ok(section.section === "parked-write");
  assert.ok(section.payload.actions.some(action => action.kind === "command" && action.command === "resolve-write-absent"));
  assert.ok(section.payload.decision?.options.some(option => option.id === "not-saved"));
  assert.ok(section.payload.decision?.options.some(option => option.id === "saved"));
}

function assertNotDone(run: ParkedChild["parked"]) {
  assert.equal(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", false);
}

function assertNoRedispatch(f: Fixture, childRunId: string) {
  assert.equal(f.database.authority.runs.listChildren(f.run.envelope.runId).length, 1);
  assert.equal(f.database.authority.runs.listChildren(f.run.envelope.runId)[0]?.envelope.runId, childRunId);
  assert.equal(f.driver.events.filter(event => event === "prepare").length, 1);
  assert.equal(f.driver.events.filter(event => event.startsWith("commit-click:")).length, 0);
}

async function parkUnknownChild(f: Fixture): Promise<ParkedChild> {
  f.driver.probeResults.push(absentProbeEvidence(f.clock.now().toISOString()));
  f.driver.commitThrows = new Error("synthetic commit failed after the actual write fence");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const child = await f.execution.step(f.run, world.SIGNAL);
  assert.equal(child.outcome.state, "parked-write");
  const parked = f.database.authority.runs.get(child.run.envelope.runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const intent = f.database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  assert.ok(intent);
  assert.equal(intent.status, "parked");
  assert.equal(intent.runId, parked.envelope.runId);
  return { parked, intent };
}

function assertHeldUnknownChild(f: Fixture, held: ParkedChild) {
  assert.equal(f.database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "queued");
  assert.equal(f.database.authority.runResults.get(held.parked.envelope.runId), undefined);
  assert.equal(f.database.authority.runResults.get(f.run.envelope.runId), undefined);
  assert.equal(f.driver.events.filter(event => event.startsWith("commit-click:")).length, 0);
  const parent = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(parent);
  for (const type of ["retry", "cancel"] as const) assertRejected(runCommand(f, type, parent));
  assertRejected(runCommand(f, "retry", held.parked));
  const owner = testWorkerLifetime(f.database, f.run.envelope.workflow, 1);
  const active = f.database.authority.runtimeConfig.get();
  assert.ok(active);
  const beforeClaim = f.database.getMeta().authorityGeneration;
  const next = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.run.envelope.workflow, workerId: owner.workerId,
    runtimeConfig: { generation: active.generation, settingsRevision: active.settingsRevision,
      settingsFingerprint: active.settingsFingerprint, configFingerprint: active.configFingerprint } });
  assert.deepEqual(next, { state: "refused", refusal: { reason: "none-eligible" } });
  assert.equal(f.database.getMeta().authorityGeneration, beforeClaim);
  assert.equal(f.database.authority.dependencies.listByParentRun(f.run.envelope.runId).length, 1);
  assert.equal(f.database.authority.runs.listChildren(f.run.envelope.runId).length, 1);
  assert.equal(f.database.authority.writeIntents.get(held.intent.writeIntentId)?.version, held.intent.version);
  assert.equal(f.driver.events.filter(event => event === "prepare").length, 1);
}

async function cancelChildAndHold(f: Fixture, held: ParkedChild) {
  const live = f.database.authority.runs.get(held.parked.envelope.runId);
  assert.ok(live);
  assert.equal(runCommand(f, "cancel", live).state, "applied");
  const cancelled = f.database.authority.runs.get(held.parked.envelope.runId);
  assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  assert.deepEqual(f.database.authority.writeIntents.get(held.intent.writeIntentId), held.intent);
  assertAnswerable(f, cancelled.envelope.runId);
  assert.equal(f.database.authority.runResults.get(f.run.envelope.runId), undefined);
  const childResult = f.database.authority.runResults.get(cancelled.envelope.runId);
  assert.ok(childResult);
  const childEvidence = terminalEvidenceResult(childResult);
  assert.ok(childEvidence?.kind === "lifecycle-evidence");
  assert.equal(childEvidence.outcome, "cancelled");
  const stepped = await f.execution.step(f.run, world.SIGNAL);
  assert.equal(stepped.outcome.state, "failed");
  const after = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(after?.lifecycle.state === "terminal" && after.lifecycle.outcome === "failed");
  const parentResult = f.database.authority.runResults.get(after.envelope.runId);
  assert.ok(parentResult);
  assert.equal(terminalEvidenceResult(parentResult)?.kind, "failed-evidence");
  assertNotDone(after);
  assertNoRedispatch(f, held.parked.envelope.runId);
  assert.equal(f.database.authority.writeIntents.get(held.intent.writeIntentId)?.status, "parked");
  assertAnswerable(f, cancelled.envelope.runId);
  return cancelled;
}

function assertReopened(f: Fixture, held: ParkedChild, cancelled: ParkedChild["parked"], generation: number) {
  const dependencies = f.database.authority.dependencies.listByParentRun(f.run.envelope.runId);
  const invocations = f.database.authority.lifecycleJournal.listDelegationInvocations(f.run.envelope.runId);
  stopSyntheticDatabaseWorkers({ database: f.database, path: f.path });
  stopSyntheticDatabaseWorkers({ database: f.database, path: f.path });
  assert.equal(f.database.getMeta().authorityGeneration, generation);
  f.closeDatabase();
  const reopened = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "child-write-reopen-test" }, { clock: f.clock });
  try {
    assert.equal(reopened.getMeta().authorityGeneration, generation);
    assert.deepEqual(reopened.authority.writeIntents.get(held.intent.writeIntentId), held.intent);
    assert.deepEqual(reopened.authority.dependencies.listByParentRun(f.run.envelope.runId), dependencies);
    assert.deepEqual(reopened.authority.lifecycleJournal.listDelegationInvocations(f.run.envelope.runId), invocations);
    assert.deepEqual(reopened.authority.runs.get(cancelled.envelope.runId), cancelled);
    assert.equal(reopened.authority.runs.listChildren(f.run.envelope.runId).length, 1);
    assert.equal(reopened.authority.writeIntents.get(held.intent.writeIntentId)?.status, "parked");
    const parent = reopened.authority.runs.get(f.run.envelope.runId);
    assert.ok(parent?.lifecycle.state === "terminal" && parent.lifecycle.outcome === "failed");
    const parentResult = reopened.authority.runResults.get(parent.envelope.runId);
    assert.ok(parentResult);
    assert.equal(terminalEvidenceResult(parentResult)?.kind, "failed-evidence");
    const childResult = reopened.authority.runResults.get(cancelled.envelope.runId);
    assert.ok(childResult);
    const childEvidence = terminalEvidenceResult(childResult);
    assert.ok(childEvidence?.kind === "lifecycle-evidence");
    assert.equal(childEvidence.outcome, "cancelled");
    assertNotDone(parent);
  } finally {
    reopened.close();
  }
}

it("retains an UNKNOWN child write as parked without retry, parent settlement or redispatch", async () => {
  const f = await childWriteRecoveryFixture(world);
  const held = await parkUnknownChild(f);
  assertHeldUnknownChild(f, held);
  const cancelled = await cancelChildAndHold(f, held);
  assertReopened(f, held, cancelled, f.database.getMeta().authorityGeneration);
});
