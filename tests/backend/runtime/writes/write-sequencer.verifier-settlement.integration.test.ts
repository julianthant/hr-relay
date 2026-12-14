import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { withBoundRunConfigFingerprint } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { createWriteSequencer, WriteParkedError } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { testRunLifecycle } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW, WRITE_FIXTURE_OBSERVATION, WriteFixtureVerify } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureDriverDeclaration } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";

const { harness, claimRunning, contextFor, intentByKey, cleanup } = createWriteSequencerTestWorld();
afterEach(cleanup);

it("holds the fenced lease and attempt through the verifier deadline and rejects late success", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const verify = defineTask(writeFixtureDriverDeclaration, WriteFixtureVerify, {
    sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
    async run({ ctx }) {
      started.resolve(ctx.signal);
      await finish.promise;
      await ctx.driver.read(WRITE_FIXTURE_OBSERVATION);
      return WriteFixtureVerify.example;
    },
  });
  const registry = buildWriteFixtureRegistry(h.world);
  const [store] = registry.stores;
  assert.ok(store?.kind === "browser");
  const sequencer = createWriteSequencer({
    lifecycle: testRunLifecycle(h.database, h.clock),
    stores: { ...registry, stores: [{ ...store, tasks: { ...store.tasks, readWriteFixtureVerify: verify } }] },
    authority: h.database,
    sessions: h.manager,
    emitter: h.emitter.emitter,
    clock: h.clock,
    ids: h.ids,
    scheduler: h.scheduler,
    taskDeadlineMs: 60_000,
    operator: "local-operator",
    log: recordingLogger().log,
  });
  const execution = assert.rejects(withBoundRunConfigFingerprint(h.manager, run.envelope.configFingerprint,
    () => sequencer.executeTransaction(contextFor(run, claim, writeFixtureSaveDescriptor)),
    { browserMode: "headless", screenshotContext: { runId: run.envelope.runId, descriptorFingerprint: run.envelope.contractFingerprint } }),
  error => error instanceof WriteParkedError && error.parkCode === "unknown");

  try {
    const signal = await Promise.race([
      started.promise,
      execution.then(() => assert.fail("the write parked before the verifier started")),
    ]);
    const [deadline] = h.scheduler.pending();
    assert.ok(deadline);
    deadline.fire();
    assert.ok(signal.aborted);
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(h.sessions.closeReasons(), [], "the transaction lease closed before its verifier settled");
    const intent = intentByKey(h.database);
    assert.ok(intent?.status === "attempting", "the intent settled while its verifier still held the driver");
    assert.deepEqual(h.database.authority.writeAttempts.get(intent.currentAttemptId)?.outcome, { state: "attempting" });
  } finally {
    finish.resolve();
    await execution;
  }

  assert.equal(h.world.events.at(-1), `subject-read:${WRITE_FIXTURE_OBSERVATION}`);
  const parked = intentByKey(h.database);
  assert.ok(parked?.status === "parked");
  assert.equal(parked.parkedCode, "unknown");
  assert.deepEqual(h.database.authority.writeAttempts.listByIntent(parked.writeIntentId).map(attempt => attempt.outcome.state), ["parked"]);
  assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-write");
  assert.deepEqual(h.database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId), []);
  assert.deepEqual(h.sessions.closeReasons(), ["poisoned"]);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
});
