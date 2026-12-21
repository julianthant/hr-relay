import { createCommandKernelTestWorld, type Harness } from "../../../support/helpers/backend/command-kernel-harness.js";
import { runWorkerLoop } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { testRunLifecycle, testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID, WriteFixtureCommit, absentProbeEvidence } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, createWriteFixtureWorld, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { oneTimeWriteDescriptor, writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { fixtureDuoCeremonyGates } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { ManualScheduler, recordingEmitter, recordingLogger } from "../../../support/helpers/phase1f-executor-harness.js";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";

const { roots, openDatabases, profiles, createHarness, runCommand } = createCommandKernelTestWorld();

const holdReason = "The fixture cannot verify a live save.";
const { __sealed: _sealed, ...commit } = WriteFixtureCommit;
const heldDescriptor = oneTimeWriteDescriptor(defineTaskContract({ ...commit,
  launch: { state: "preview-only", reason: holdReason, stopPoint: "Stops before Save." } }));

afterEach(async () => {
  for (const database of openDatabases.splice(0)) database.close();
  for (const profile of profiles.splice(0)) await profile.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("write resolution", () => {
  async function parkOnWrite(harness: Harness) {
    const active = harness.database.authority.runtimeConfig.get(); assert.ok(active);
    const world = createWriteFixtureWorld(), stores = buildWriteFixtureRegistry(world), sessions = writeFixtureSessions(world);
    const scheduler = new ManualScheduler(harness.clock), ids = sequentialIdFactory("b"), emitter = recordingEmitter().emitter, log = recordingLogger().log;
    harness.clock.advanceWall(Date.parse("2026-08-03T09:00:00.000Z") - harness.clock.nowMs());
    const run = RunRecordSchema.parse(writeFixtureQueuedRun());
    harness.database.authority.runs.enqueue({ ...run, envelope: { ...run.envelope, configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId } });
    const ports = testWorkerPorts(harness.database, harness.clock, { path: join(harness.stateRoot, "state.db"), descriptor: writeFixtureDescriptor, poolIndex: 1 });
    const slot = harness.database.authority.workerSlots.list(writeFixtureDescriptor.id)[0];
    world.probeResults.push(absentProbeEvidence(NOW)); world.commitThrows = new Error("probe returned unknown");
    await runWorkerLoop({ ...ports, workflowId: writeFixtureDescriptor.id, workerId: slot.workerId, descriptor: writeFixtureDescriptor,
      stores, authority: harness.database, sessionFactory: sessions.factory, emitter, clock: harness.clock, ids, scheduler,
      taskDeadlineMs: 60_000, sessionAcquireMs: 20_000, duoCeremony: await fixtureDuoCeremonyGates(harness.clock), heartbeatIntervalMs: 600_000,
      idleRepollMs: 1_000, log, stopSignal: new AbortController().signal, exitWhenIdle: true,
      writeSequencerFor: manager => createWriteSequencer({ lifecycle: testRunLifecycle(harness.database, harness.clock), stores,
        authority: harness.database, sessions: manager, emitter, clock: harness.clock, ids, scheduler, taskDeadlineMs: 60_000,
        operator: "local-operator", log  }) });
    const parked = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID); assert.ok(parked && parked.lifecycle.state === "parked-write");
    const intent = harness.database.authority.writeIntents.listByRun(WRITE_FIXTURE_RUN_ID)[0]; assert.ok(intent.status === "parked"); if (intent.status !== "parked") throw new Error("fixture intent must be parked");
    return { runId: WRITE_FIXTURE_RUN_ID, version: parked.version, intent };
  }

  it("resolves a parked write through the typed executor seam inside the command transaction", async () => {
    const harness = await createHarness();
    const parked = await parkOnWrite(harness);
    const result = harness.kernel.execute(runCommand("resolve-write-absent", parked.runId, parked.version, {
      target: {
        runId: parked.runId,
        expectedVersion: parked.version,
        writeIntentId: parked.intent.writeIntentId, writeAttemptId: parked.intent.currentAttemptId, bindingProofDigest: parked.intent.bindingProofDigest,
        intentGeneration: 1,
      },
      payload: { occurrenceKeyDigest: parked.intent.idempotencyKeyDigest },
    }));
    assert.equal(result.state, "applied");
    assert.deepEqual(harness.writeCalls, [`resolve-write-absent:${parked.runId}`]);
    assert.equal(harness.database.authority.runs.get(parked.runId)?.lifecycle.state, "queued");
    const queuedIntent = harness.database.authority.writeIntents.get(parked.intent.writeIntentId);
    assert.ok(queuedIntent?.status === "parked");
    assert.equal(queuedIntent.recheck?.commandId, result.commandId);
  });

  it.each(["recheck-write", "resolve-write-absent"] as const)("refuses %s under a live launch hold and preserves parked authority", async type => {
    const harness = await createHarness(undefined, { descriptors: [heldDescriptor] });
    const { runId, version, intent } = await parkOnWrite(harness);
    const { runs, writeIntents, writeAttempts, timelineEvents, workerSlots, commandAudits } = harness.database.authority;
    const retained = () => ({
      run: runs.get(runId),
      intent: writeIntents.get(intent.writeIntentId),
      attempts: writeAttempts.listByIntent(intent.writeIntentId),
      events: timelineEvents.page({ runId }),
      workers: workerSlots.list(writeFixtureDescriptor.id),
    });
    const before = retained();
    assert.equal(before.run?.lifecycle.state, "parked-write");
    assert.deepEqual(before.intent, intent);
    assert.equal(before.attempts[0]?.outcome.state, "parked");
    const request = runCommand(type, runId, version, {
      target: { runId, expectedVersion: version, writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId,
        bindingProofDigest: intent.bindingProofDigest, intentGeneration: intent.generation },
      payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest },
    });
    const result = harness.kernel.execute(request);
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    assert.equal(result.message, holdReason);
    assert.equal(commandAudits.findByCommand(request.commandId)?.writeResolution, undefined);
    assert.deepEqual(harness.writeCalls, []);
    assert.deepEqual(retained(), before);
  });

  it("refuses every parked-write command when the stored workflow is undeclared", async () => {
    const harness = await createHarness(undefined, { descriptors: [] });
    const parked = await parkOnWrite(harness);
    for (const type of ["recheck-write", "resolve-write-absent", "fail-read-back"] as const) {
      const result = harness.kernel.execute(runCommand(type, parked.runId, parked.version, {
        target: { runId: parked.runId, expectedVersion: parked.version, writeIntentId: parked.intent.writeIntentId,
          writeAttemptId: parked.intent.currentAttemptId, bindingProofDigest: parked.intent.bindingProofDigest,
          intentGeneration: parked.intent.generation },
        payload: { occurrenceKeyDigest: parked.intent.idempotencyKeyDigest },
      }));
      assert.ok(result.state === "rejected");
      assert.equal(result.code, "target-not-found");
    }
    assert.deepEqual(harness.writeCalls, []);
    assert.equal(harness.database.authority.runs.get(parked.runId)?.version, parked.version);
  });

  it("CAS-conflicts on a stale version and rejects a stale intent generation", async () => {
    const harness = await createHarness();
    const parked = await parkOnWrite(harness);
    const stale = harness.kernel.execute(runCommand("resolve-write-absent", parked.runId, parked.version + 3, {
      target: {
        runId: parked.runId,
        expectedVersion: parked.version + 3,
        writeIntentId: parked.intent.writeIntentId, writeAttemptId: parked.intent.currentAttemptId, bindingProofDigest: parked.intent.bindingProofDigest,
        intentGeneration: 1,
      },
      payload: { occurrenceKeyDigest: parked.intent.idempotencyKeyDigest },
    }));
    assert.equal(stale.state, "conflict");

    const staleGeneration = harness.kernel.execute(runCommand("resolve-write-absent", parked.runId, parked.version, {
      target: {
        runId: parked.runId,
        expectedVersion: parked.version,
        writeIntentId: parked.intent.writeIntentId, writeAttemptId: parked.intent.currentAttemptId, bindingProofDigest: parked.intent.bindingProofDigest,
        intentGeneration: 4,
      },
      payload: { occurrenceKeyDigest: parked.intent.idempotencyKeyDigest },
    }));
    assert.equal(staleGeneration.state, "rejected");
    if (staleGeneration.state === "rejected") assert.equal(staleGeneration.code, "invalid-state");
    assert.deepEqual(harness.writeCalls, []);
    assert.equal(harness.database.authority.runs.get(parked.runId)?.lifecycle.state, "parked-write");
  });
});
