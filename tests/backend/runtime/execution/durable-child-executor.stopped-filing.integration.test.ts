import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { childPrerequisiteModules, childSaveAndFileBatch } from "../../../support/fixtures/child-execution-write-workflow.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { createWriteFixtureWorld, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

it("keeps the answered member's receipt and finishes the stopped batch without admitting a filing", async () => {
  const driver = createWriteFixtureWorld();
  const { stores, modules } = childPrerequisiteModules(driver);
  const { descriptor } = childSaveAndFileBatch;
  const h = await world.executorHarness({ descriptor, stores, sessions: writeFixtureSessions(driver) });
  const { database, clock, path } = h.authority;
  const sequencer = createWriteSequencer({ lifecycle: h.deps.lifecycle, stores, authority: database, sessions: h.manager,
    emitter: h.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: h.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: h.deps.log });
  const execution = canonicalChildExecution({ ...h.deps, writeSequencer: sequencer }, database, path,
    id => id === descriptor.id ? descriptor : modules.find(module => module.descriptor.id === id)?.descriptor);
  const root = execution.start(descriptor, { emplId: WRITE_FIXTURE_EID, text: "Synthetic filing", mode: "ok" }, { dryRun: false });
  const rootId = root.envelope.runId;
  const { runs, writeIntents, writeAttempts } = database.authority;
  const now = clock.now().toISOString();
  const command = { family: "run", source: "dashboard", requestedBy: "local-operator", requestedAt: now } as const;
  driver.probeResults.push(absentProbeEvidence(now));
  driver.afterCommitClickBeforeTaskSettlement = async () => {
    const current = runs.get(rootId);
    assert.ok(current);
    assert.equal(execution.kernel.execute({ ...command, commandId: randomUUID(), type: "cancel",
      target: { runId: rootId, expectedVersion: current.version } }).state, "applied");
    throw new Error("Save response lost");
  };

  assert.equal((await execution.step(root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const memberStep = await execution.step(root, world.SIGNAL);
  assert.equal(memberStep.outcome.state, "parked-write");
  const runId = memberStep.run.envelope.runId;
  const member = runs.get(runId);
  assert.ok(member?.lifecycle.state === "parked-write" && member.cancelRequested);
  const intent = writeIntents.get(member.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  assert.equal(execution.kernel.execute({ ...command, commandId: randomUUID(), type: "recheck-write",
    target: { runId, expectedVersion: member.version, writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId,
      intentGeneration: intent.generation, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, operatorConfirmedSaved: true } }).state, "applied");
  driver.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });

  assert.equal((await execution.step(root, world.SIGNAL)).outcome.state, "abandoned");
  const cancelled = runs.get(runId);
  assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  assert.equal(writeIntents.get(intent.writeIntentId)?.status, "committed");
  assert.deepEqual(writeIntents.getPublication(intent.writeIntentId)?.ledger.proof.value, { transactionId: "T123456" });
  assert.equal(writeAttempts.listByIntent(intent.writeIntentId).length, 1);
  assert.equal(driver.events.filter(event => event.startsWith("commit-click:")).length, 1);
  assert.deepEqual(runs.listChildren(runId), []);
  assert.deepEqual(database.authority.delegationManifests.listByParentRun(runId), []);

  const runtime = database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = runtime;
  const { workerId } = testWorkerLifetime(database, descriptor.id, 1);
  assert.deepEqual(execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId,
    runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } }),
  { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  const stopped = runs.get(rootId);
  assert.ok(stopped?.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "cancelled");
});
