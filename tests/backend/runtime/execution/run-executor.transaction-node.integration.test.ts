import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { withTriggersDropped } from "../../../support/fixtures/storage/predecessor-worker-custody.js";
import { afterEach, it } from "vitest";
import { RunLifecycleRefusedError, RunRecordService, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import type { RunExecutorDependencies } from "../../../../src/backend/runtime/execution/run-execution-contract.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { withBoundRunConfigFingerprint } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { WriteParkedError } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { captureRunContinuation } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { recordBrowserAction } from "../../../../src/backend/systems/browser-shared/action-notes.js";
import { deriveItemId } from "../../../../src/rules/identity/identifiers.js";
import { TransactionOutcomeSchema } from "../../../../src/rules/write-safety/write-safety-primitives.js";
import { testRunLifecycle, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import {
  absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID,
  WRITE_FIXTURE_WORKFLOW_ID, WriteFixtureCommit,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { WRITE_FIXTURE_MOVED_EID, writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { recordingLogger } from "../../../support/helpers/phase1f-executor-harness.js";

const { harness, cleanup } = createWriteSequencerTestWorld();
afterEach(cleanup);

type Harness = Awaited<ReturnType<typeof harness>>;
type Sequencer = NonNullable<RunExecutorDependencies["writeSequencer"]>;
const matchKey = `eid:${WRITE_FIXTURE_EID}`;
const itemId = deriveItemId(WRITE_FIXTURE_WORKFLOW_ID, matchKey);

function enqueueWrite(h: Harness): void {
  assert.equal(h.database.authority.runs.enqueue(writeFixtureQueuedRun({ itemId })).state, "inserted");
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
}

function executeNext(h: Harness, writeSequencer: Sequencer = h.sequencer, taskNotes?: RunExecutorDependencies["taskNotes"], logger = recordingLogger()) {
  const { database, clock, world, manager } = h;
  const { workerId } = testWorkerLifetime(database, WRITE_FIXTURE_WORKFLOW_ID, 1);
  const claimed = database.authority.runs.claimNext({ workflow: WRITE_FIXTURE_WORKFLOW_ID, workerId, now: clock.now().toISOString() });
  assert.ok(claimed.state === "claimed", JSON.stringify(claimed));
  const { run } = claimed;
  const { configFingerprint, contractFingerprint, runId } = run.envelope;
  const deps: RunExecutorDependencies = {
    lifecycle: testRunLifecycle(database, clock), descriptor: writeFixtureDescriptor, stores: buildWriteFixtureRegistry(world),
    authority: database, sessions: manager, emitter: h.emitter.emitter, clock, ids: h.ids, scheduler: h.scheduler,
    taskDeadlineMs: 60_000, log: logger.log, writeSequencer,
    ...(taskNotes === undefined ? {} : { taskNotes }),
  };
  const claim = { workerId, claimGeneration: run.claimGeneration };
  return withBoundRunConfigFingerprint(manager, configFingerprint,
    () => executeClaimedRun(deps, { run, claim, signal: new AbortController().signal }), { browserMode: "headless",
    screenshotContext: { runId, descriptorFingerprint: contractFingerprint } });
}

function divergentSettlement(h: Harness): Sequencer {
  return { ...h.sequencer, async executeTransaction(context) {
    await h.sequencer.executeTransaction(context);
    return { disposition: "committed", proofSource: "normal-output", output: WriteFixtureCommit.example,
      proof: { transactionId: "T234567" } };
  } };
}

it.each(["equal", "different"] as const)("requires a durable checkpoint with %s settlement evidence", async evidence => {
  const h = await harness();
  enqueueWrite(h);

  const outcome = await executeNext(h, evidence === "equal" ? h.sequencer : divergentSettlement(h));

  const { authority } = h.database;
  const checkpoint = authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, itemId, WRITE_FIXTURE_NODE_ID);
  assert.ok(checkpoint);
  assert.deepEqual(TransactionOutcomeSchema.parse(checkpoint.output.value).proof.value, WriteFixtureCommit.example);
  assert.deepEqual(authority.writeIntents.listByRun(WRITE_FIXTURE_RUN_ID).map(intent => intent.status), ["committed"]);
  if (evidence === "equal") {
    assert.deepEqual(outcome, { state: "done", runId: WRITE_FIXTURE_RUN_ID });
  } else {
    assert.ok(outcome.state === "failed", JSON.stringify(outcome));
    assert.match(authority.failures.get(outcome.failureId)?.summary ?? "", /durable checkpoint does not carry the settlement/u);
  }
});

async function queueSuccessor(mode: "drift" | "source-bound" | "continuation") {
  const h = await harness();
  enqueueWrite(h);
  assert.equal((await executeNext(h, divergentSettlement(h))).state, "failed");

  const { authority } = h.database;
  const source = authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(source);
  const continuation = captureRunContinuation(authority, source);
  assert.deepEqual(continuation.checkpoints.map(checkpoint => checkpoint.nodeId), [WRITE_FIXTURE_NODE_ID]);
  const changedInput = { eid: mode === "drift" ? WRITE_FIXTURE_MOVED_EID : WRITE_FIXTURE_EID };
  const lifecycle = new RunRecordService({
    resolveDescriptor: id => id === writeFixtureDescriptor.id ? writeFixtureDescriptor : undefined,
    database: h.database, clock: h.clock, ids: { uuid: randomUUID }, publishQueued: () => {} });
  const successor = requireLifecycleApplied(lifecycle.create({
    commandId: randomUUID(), code: writeFixtureDescriptor.code, matchKey, workflow: WRITE_FIXTURE_WORKFLOW_ID,
    descriptorVersion: source.envelope.descriptorVersion, contractFingerprint: source.envelope.contractFingerprint,
    configFingerprint: source.envelope.configFingerprint, configSnapshotId: source.envelope.configSnapshotId,
    resolvedInstance: source.envelope.resolvedInstance, priority: source.envelope.priority, shape: "single", dryRun: false,
    input: { ...source.input, raw: changedInput, parsed: { ...source.input.parsed, value: changedInput } },
    retryOf: source.envelope.runId, runtimeConfig: selectRunRuntime(authority),
    ...(mode === "source-bound" ? { sourceBound: {
      source: { runId: source.envelope.runId, expectedVersion: source.version, intent: "rerun" as const, selectedStepKeys: [WRITE_FIXTURE_NODE_ID] },
      warnings: [], warningDigest: "a".repeat(64), confirmationCommandId: randomUUID(),
    } } : { continuation }),
  }));
  return { h, authority, source, successor };
}

it.each(["source-bound", "continuation"] as const)("keeps a damaged foreign checkpoint private on a %s start", async mode => {
  const { h, authority, source, successor } = await queueSuccessor(mode);
  assert.equal(successor.envelope.sourceBound !== undefined, mode === "source-bound");
  assert.equal(successor.envelope.continuation !== undefined, mode === "continuation");
  assert.notEqual(source.envelope.attempt, successor.envelope.attempt);
  const secret = "invented-private-checkpoint-quill";
  const attempt = mode === "source-bound" ? successor.envelope.attempt : source.envelope.attempt;
  using raw = new DatabaseSync(h.authorityPath);
  withTriggersDropped(raw, ["run_checkpoints"], () => {
    const update = raw.prepare("UPDATE run_checkpoints SET attempt=?, payload_json=json_set(payload_json, ?, 1) WHERE run_id=? AND node_id=?");
    assert.equal(update.run(attempt, `$."${secret}"`, source.envelope.runId, WRITE_FIXTURE_NODE_ID).changes, 1);
  });
  const logger = recordingLogger();
  const outcome = await executeNext(h, h.sequencer, undefined, logger);
  assert.ok(outcome.state === "failed", JSON.stringify(outcome));
  assert.equal(outcome.runId, successor.envelope.runId);
  const failure = authority.failures.get(outcome.failureId);
  assert.ok(failure);
  assert.equal(failure.code, "EARLIER_SAVE_UNREADABLE");
  assert.equal(failure.writeState, mode === "continuation" ? "unknown" : "not-attempted");
  assert.deepEqual(failure.action, mode === "continuation" ? { operation: "commit" } : undefined);
  assert.equal(failure.transient, false);
  assert.deepEqual(failure.remediation.map(action => action.kind), ["operator-action"]);
  assert.equal(failure.summary, `[${WriteFixtureCommit.id}] EARLIER_SAVE_UNREADABLE: Relay could not read an earlier save. Ask support to check it.`);
  assert.deepEqual(failure.debug?.causes, []);
  assert.equal(JSON.stringify([failure, logger.entries(), h.emitter.events()]).includes(secret), false);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  assert.deepEqual(authority.writeIntents.listByRun(successor.envelope.runId), []);
  assert.throws(() => authority.runCheckpoints.listByAttempt(WRITE_FIXTURE_WORKFLOW_ID, itemId, WRITE_FIXTURE_NODE_ID, attempt),
    (error: unknown) => error instanceof Error && error.message === "run-checkpoint-payload-invalid" && error.cause === undefined);
});

it("refuses a continuation with different bindings before calling the sequencer again", async () => {
  const { h, authority, successor } = await queueSuccessor("drift");
  const eventsBefore = [...h.world.events];
  const intentsBefore = authority.writeIntents.listByRun(WRITE_FIXTURE_RUN_ID);
  const executeTransaction = async (): Promise<never> => assert.fail("the mismatched run reached the write sequencer");

  const outcome = await executeNext(h, { ...h.sequencer, executeTransaction });

  assert.ok(outcome.state === "failed", JSON.stringify(outcome));
  assert.equal(outcome.runId, successor.envelope.runId);
  const failure = authority.failures.get(outcome.failureId);
  assert.equal(failure?.code, "RUN_CONTINUATION_REFUSED");
  assert.match(failure?.summary ?? "", /run-continuation-transaction-input-mismatch/u);
  assert.deepEqual(h.world.events, eventsBefore);
  assert.deepEqual(authority.writeIntents.listByRun(WRITE_FIXTURE_RUN_ID), intentsBefore);
  assert.deepEqual(authority.writeIntents.listByRun(successor.envelope.runId), []);
});

it.each(["exact", "different"] as const)("authenticates a park signal with the %s intent generation", async generation => {
  const h = await harness({ captureFailure: "after-submit" });
  enqueueWrite(h);
  const result = executeNext(h, { ...h.sequencer, async executeTransaction(context) {
    try {
      return await h.sequencer.executeTransaction(context);
    } catch (error) {
      if (!(error instanceof WriteParkedError) || generation === "exact") throw error;
      throw new WriteParkedError({ writeIntentId: error.writeIntentId, intentGeneration: error.intentGeneration + 1,
        parkCode: error.parkCode, message: error.message });
    }
  } });

  const outcome = generation === "exact" ? await result : await assert.rejects(result, /park signal does not match durable state/u);
  const { authority } = h.database;
  const [intent] = authority.writeIntents.listByRun(WRITE_FIXTURE_RUN_ID);
  const run = authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(intent?.status === "parked" && run?.lifecycle.state === "parked-write");
  assert.equal(run.lifecycle.writeIntentId, intent.writeIntentId);
  assert.equal(run.lifecycle.intentGeneration, intent.generation);
  if (generation === "exact") assert.deepEqual(outcome, { state: "parked-write", runId: WRITE_FIXTURE_RUN_ID,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, code: run.lifecycle.code });
  assert.equal(authority.runResults.get(WRITE_FIXTURE_RUN_ID), undefined);
  assert.equal(authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, itemId, WRITE_FIXTURE_NODE_ID), undefined);
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
});

it("abandons on transaction owner loss before publishing deferred action notes", async () => {
  const h = await harness();
  enqueueWrite(h);
  let actionRecorded = false;
  const attemptedNotes: string[] = [];
  const outcome = await executeNext(h, { ...h.sequencer, async executeTransaction() {
    actionRecorded = recordBrowserAction("read", "probe-result");
    throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  } }, {
    emitRunAction({ action }) {
      attemptedNotes.push(action.targetId);
      return assert.fail("lost transaction owner attempted to publish a browser action");
    },
    emitRunLog() { return assert.fail("lost transaction owner attempted to publish a run note"); },
  });

  assert.equal(actionRecorded, true);
  assert.deepEqual(outcome, { state: "abandoned", runId: WRITE_FIXTURE_RUN_ID, reason: "run lifecycle lost" });
  assert.deepEqual(attemptedNotes, []);
  const { authority } = h.database;
  assert.equal(authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state, "running");
  assert.equal(authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, itemId, WRITE_FIXTURE_NODE_ID), undefined);
  assert.equal(authority.runResults.get(WRITE_FIXTURE_RUN_ID), undefined);
  assert.deepEqual(authority.failures.listByRun(WRITE_FIXTURE_RUN_ID), []);
});
