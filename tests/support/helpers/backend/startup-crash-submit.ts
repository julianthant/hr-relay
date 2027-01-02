import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { WorkerSessionManager, withBoundRunConfigFingerprint } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { RunClaimTokenSchema } from "../../../../src/models/run/worker.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { testAdmittedWorker, testRunContinuation, testRunLifecycle, testWorkerLifetime } from "../../fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_KEY, WriteFixtureCommit } from "../../fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor as descriptor, writeFixtureQueuedRun, writeFixtureTransactionNode } from "../../fixtures/write-sequencer-descriptors.js";
import { buildWriteFixtureRegistry, createWriteFixtureWorld, writeFixtureSessions } from "../../fixtures/write-sequencer-fixtures.js";
import { duoCeremonyGatesOver } from "../duo-ceremony-fixtures.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler, recordingEmitter, recordingLogger } from "../phase1f-executor-harness.js";
import type { createRunRecordServiceTestWorld } from "./run-record-service-world.js";

type World = ReturnType<typeof createRunRecordServiceTestWorld>;
type Fixture = Awaited<ReturnType<World["fixture"]>>;
type Interrupted = Pick<Awaited<ReturnType<World["interruptedFixture"]>>, "database" | "clock" | "service" | "lock" | "recoveryRequest">;
const node = writeFixtureTransactionNode(descriptor);

export function createSubmit(f: Fixture) {
  const { envelope, input } = RunRecordSchema.parse(writeFixtureQueuedRun({ dryRun: false }));
  const { workerId } = testAdmittedWorker(f.database, f.clock, { path: join(f.root, "state.db"), workflow: descriptor.id, poolIndex: 1, browserSystems: ["ucpath"] });
  const run = requireLifecycleApplied(f.service.create({ ...f.request, code: descriptor.code, workflow: descriptor.id,
    matchKey: `eid:${WRITE_FIXTURE_EID}`, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    resolvedInstance: envelope.resolvedInstance, dryRun: envelope.dryRun, input }));
  return { runId: run.envelope.runId, workerId };
}

function captureSubmit(f: Interrupted, run: RunRecord) {
  const { authority } = f.database;
  const { runId, traceId } = run.envelope;
  assert.deepEqual(authority.runs.get(runId), run);
  const [intent] = authority.writeIntents.listByRun(runId);
  assert.ok(intent?.status === "attempting");
  assert.equal(intent.workflowId, descriptor.id);
  assert.equal(intent.taskId, WriteFixtureCommit.id);
  assert.equal(intent.idempotencyKey, WRITE_FIXTURE_KEY);
  assert.equal(intent.bindingProof.afterPrepareSpanPath, `${traceId}/${node.id}/prepare`);
  const attempt = authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt?.outcome.state === "attempting");
  assert.deepEqual(attempt.bindingProof, intent.bindingProof);
  const parked = requireLifecycleApplied(f.service.recoverCrash({ ...f.recoveryRequest, expectedVersion: run.version }, f.lock));
  assert.ok(parked.lifecycle.state === "parked-write");
  assert.equal(parked.lifecycle.writeIntentId, intent.writeIntentId);
  assert.equal(parked.lifecycle.intentGeneration, intent.generation);
  return { parked, intent, attempt };
}

export async function interruptSubmit(f: Interrupted, run: RunRecord) {
  const { database, clock } = f;
  const claim = RunClaimTokenSchema.parse(f.recoveryRequest.claim);
  assert.equal(claim.workerId, testWorkerLifetime(database, descriptor.id, 1).workerId);
  assert.equal(run.claimGeneration, claim.claimGeneration);
  assert.ok(run.lifecycle.state === "running" && run.lifecycle.currentNodeId === node.id);
  assert.equal(run.lifecycle.workerId, claim.workerId);
  assert.equal(run.envelope.dryRun, false);
  assert.equal(run.envelope.workflow, descriptor.id);
  assert.equal(run.envelope.contractFingerprint, descriptor.contractFingerprint);
  assert.equal(run.pause, undefined);
  assert.deepEqual(database.authority.writeIntents.listByRun(run.envelope.runId), []);
  const driver = createWriteFixtureWorld();
  driver.probeResults.push(absentProbeEvidence(f.recoveryRequest.now));
  let crash: ReturnType<typeof captureSubmit> | undefined;
  driver.afterCommitClickBeforeTaskSettlement = async () => {
    crash = captureSubmit(f, run);
  };
  const stores = buildWriteFixtureRegistry(driver);
  const scheduler = new ManualScheduler(clock);
  const sessions = new WorkerSessionManager({ workerId: claim.workerId, workflowId: run.envelope.workflow, stores,
    factory: writeFixtureSessions(driver).factory, clock, scheduler, acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
    browserScreenshotCapture: { capture: async () => undefined }, duoCeremony: duoCeremonyGatesOver(database, clock, scheduler) });
  try {
    const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(database, clock), stores, authority: database, sessions,
      emitter: recordingEmitter().emitter, clock, ids: { uuid: randomUUID }, scheduler, taskDeadlineMs: 60_000, operator: "local-operator", log: recordingLogger().log });
    await assert.rejects(withBoundRunConfigFingerprint(sessions, run.envelope.configFingerprint,
      () => sequencer.executeTransaction({ run, claim, descriptor, node, scope: { input: { eid: WRITE_FIXTURE_EID }, outputs: {} },
        dryRun: run.envelope.dryRun, signal: new AbortController().signal }),
      { browserMode: "headless", screenshotContext: { runId: run.envelope.runId, descriptorFingerprint: descriptor.contractFingerprint } }),
      /write intent .* is at version 2, not 1; the transition is stale/u);
  } finally {
    await sessions.closeAll("worker-stop");
  }
  assert.ok(crash);
  assert.deepEqual(driver.events.filter(event => event.startsWith("commit-click:")), ["commit-click:ucpath.write-fixture.save-submit"]);
  assert.deepEqual(database.authority.runs.get(run.envelope.runId), crash.parked);
  return crash;
}

export function assertSubmitResolution(database: AuthorityDatabase, clock: Fixture["clock"], run: RunRecord) {
  const { runId } = run.envelope;
  assert.deepEqual(database.authority.evidenceReceipts.listByRun(runId), []);
  assert.deepEqual(database.authority.confirmedTransactionSources.select({ runId, from: "0001-01-01", to: "9999-12-31" }).eventIds, []);
  const [intent] = database.authority.writeIntents.listByRun(runId);
  assert.ok(intent?.status === "parked");
  const now = clock.now().toISOString();
  const command = CommandRequestSchema.parse({ family: "run", type: "fail-read-back", commandId: randomUUID(), requestedAt: now,
    requestedBy: "local-operator", source: "dashboard", payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest },
    target: { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest } });
  assert.ok(command.family === "run" && command.type === "fail-read-back");
  const resolution = createWriteResolutionExecutor({ continuation: testRunContinuation(database, clock), ids: { uuid: randomUUID },
    descriptors: { resolve: id => id === descriptor.id ? descriptor : undefined } });
  const { outcome } = resolution.recheck(database.authority, { command, run, intent, now, auditId: randomUUID() });
  assert.equal(outcome.run.lifecycle.state, "queued");
  assert.equal(outcome.run.envelope.startAt, node.id);
  assert.deepEqual(database.authority.runs.get(runId), run);
  assert.deepEqual(database.authority.writeIntents.listByRun(runId), [intent]);
}
