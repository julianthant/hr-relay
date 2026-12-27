import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { RunId } from "../../../../src/rules/identity/ids.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { childWriteRecoveryRoot } from "../../../support/fixtures/child-execution-write-workflow.js";
import { absentProbeEvidence, WriteFixtureCommit, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_KEY } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { rewritePredecessorCommand } from "../../../support/fixtures/storage/predecessor-worker-custody.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { childWriteRecoveryFixture } from "../../../support/helpers/backend/child-write-recovery-fixture.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { interruptedAttempt, interruptedIntent, restoreEarlierFence, stoppedCrash } from "../../../support/helpers/backend/startup-crash.js";
import { detachBoundFixtureWorkers } from "../../../support/helpers/synthetic-database-admission.js";

const world = createRunExecutorTestWorld(() => createBoundProfileFixture({ sharedMachine: true }));
afterEach(world.cleanup);

const writeWorld = () => childWriteRecoveryFixture(world);

function interruptChild(f: Awaited<ReturnType<typeof writeWorld>>, runId: RunId) {
  const { database, profile, clock } = f;
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "running");
  assert.equal(run.lifecycle.currentNodeId, WRITE_FIXTURE_NODE_ID);
  assert.equal(run.envelope.workflow, writeFixtureDescriptor.id);
  assert.equal(run.envelope.contractFingerprint, writeFixtureDescriptor.contractFingerprint);
  assert.equal(run.envelope.dryRun, false);
  const { workerId } = testWorkerLifetime(database, childWriteRecoveryRoot.descriptor.id, 1);
  assert.equal(run.lifecycle.workerId, workerId);
  const claim = { workerId, claimGeneration: run.claimGeneration };
  const [intent] = database.authority.writeIntents.listByRun(runId);
  assert.ok(intent?.status === "attempting");
  assert.equal(intent.workflowId, run.envelope.workflow);
  assert.equal(intent.taskId, WriteFixtureCommit.id);
  assert.equal(intent.idempotencyKey, WRITE_FIXTURE_KEY);
  assert.equal(intent.bindingProof.afterPrepareSpanPath, `${run.envelope.traceId}/${WRITE_FIXTURE_NODE_ID}/prepare`);
  const attempt = database.authority.writeAttempts.get(intent.currentAttemptId);
  assert.ok(attempt?.outcome.state === "attempting");
  assert.deepEqual(attempt.bindingProof, intent.bindingProof);
  const recoveryRequest = { commandId: randomUUID(), runId, claim, expectedVersion: run.version, now: clock.now().toISOString() };
  const parked = requireLifecycleApplied(f.execution.lifecycle.recoverCrash(recoveryRequest, profile.lifetime));
  assert.equal(parked.lifecycle.state, "parked-write");
  return { run, recoveryRequest, parked, intent, attempt };
}

async function delegatedSave() {
  const f = await writeWorld();
  const { database, profile, clock, driver, execution } = f;
  assert.equal(f.run.envelope.workflow, childWriteRecoveryRoot.descriptor.id);
  assert.equal((await execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const children = database.authority.runs.listChildren(f.run.envelope.runId);
  assert.equal(children.length, 1);
  const { runId } = children[0].envelope;
  assert.notEqual(children[0].envelope.workflow, f.run.envelope.workflow);
  const [invocation] = database.authority.lifecycleJournal.listDelegationInvocations(f.run.envelope.runId);
  assert.ok(invocation);
  driver.probeResults.push(absentProbeEvidence(clock.now().toISOString()));
  let crash: ReturnType<typeof interruptChild> | undefined;
  driver.afterCommitClickBeforeTaskSettlement = async () => {
    crash = interruptChild(f, runId);
  };
  const child = await execution.step(f.run, world.SIGNAL);
  assert.equal(child.run.envelope.runId, runId);
  assert.equal(child.outcome.state, "abandoned");
  assert.ok(crash);
  assert.deepEqual(child.claim, crash.recoveryRequest.claim);
  assert.deepEqual(database.authority.runs.get(runId), crash.parked);
  using raw = new DatabaseSync(f.path);
  const claims = raw.prepare(`SELECT id, json_extract(request_json,'$.request.workflow') AS home FROM commands
    WHERE json_extract(request_json,'$.operation')='claim-next' AND json_extract(outcome_json,'$.result.runId')=?`).all(runId);
  assert.equal(claims.length, 1);
  const { id: acquisition, home } = claims[0];
  assert.ok(typeof acquisition === "string");
  assert.equal(home, f.run.envelope.workflow);
  restoreEarlierFence(raw, crash.intent, crash.attempt);
  return { ...crash, database, clock, driver, service: execution.lifecycle, acquisition, invocation, path: f.path, root: f.stateRoot,
    machine: profile.machine, admission: profile.admission, lock: profile.lifetime,
    async closeController() {
      await f.sessions.closeAll("worker-stop");
      detachBoundFixtureWorkers(database);
      f.closeDatabase();
      await profile.closeController();
    } };
}

it.each(["authenticated home", "child workflow", "unrelated home", "missing manifest", "changed child creation"] as const)(
  "reopens a delegated interrupted save with %s", async history => {
    const f = await delegatedSave();
    const { parked, intent, attempt } = f;
    const { runId, now } = f.recoveryRequest;
    const proved = history === "authenticated home";
    if (!proved) {
      using raw = new DatabaseSync(f.path);
      if (history === "missing manifest") {
        rewritePredecessorCommand(raw, f.invocation.commandId, (_, request) => ({ ...request, manifestId: randomUUID() }));
      } else if (history === "changed child creation") {
        const create = lifecycleCommandId("delegation-child-create", { invocationCommandId: f.invocation.commandId, index: 0 });
        rewritePredecessorCommand(raw, create, (_, request) => ({ ...request, dryRun: !request.dryRun }));
      } else {
        const workflow = history === "child workflow" ? f.run.envelope.workflow : "person-lookup";
        rewritePredecessorCommand(raw, f.acquisition, (_, request) => ({ ...request, workflow }));
      }
    }
    const result = await stoppedCrash(f);
    assert.ok(result);
    assert.deepEqual(f.driver.events.filter(event => event.startsWith("commit-click:")), ["commit-click:ucpath.write-fixture.save-submit"]);
    assert.deepEqual(result.run, parked);
    assert.deepEqual(result.intents, [proved ? interruptedIntent(intent, now) : intent]);
    assert.deepEqual(result.attempts, [proved ? interruptedAttempt(attempt, now) : attempt]);
    assert.deepEqual(result.receipts, []);
    assert.deepEqual(result.confirmations, []);
    assert.deepEqual(result.warnings.map(note => note.links), proved ? [] : [[{ kind: "run", runId }]]);
  });
