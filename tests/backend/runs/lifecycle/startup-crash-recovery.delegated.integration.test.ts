import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { rewritePredecessorCommand } from "../../../support/fixtures/storage/predecessor-worker-custody.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { createDelegationFixture } from "../../../support/helpers/backend/delegation-policy-world.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { interruptedAttempt, interruptedIntent, stageEarlierCrash, stoppedCrash } from "../../../support/helpers/backend/startup-crash.js";
import { detachBoundFixtureWorkers } from "../../../support/helpers/synthetic-database-admission.js";

const world = createRunExecutorTestWorld(() => createBoundProfileFixture({ sharedMachine: true }));
afterEach(world.cleanup);

async function delegatedSave() {
  const f = await createDelegationFixture(world, { policy: "cascade" });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const { database, profile, clock } = f;
  const service = f.execution.lifecycle;
  const { workflow } = f.root.envelope;
  const child = f.child();
  assert.notEqual(child.envelope.workflow, workflow);
  const { runId } = child.envelope;
  const { workerId } = testWorkerLifetime(database, workflow, 1);
  const runtime = database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const acquisition = randomUUID();
  const claimed = requireLifecycleApplied(service.claimNext({ commandId: acquisition, workflow, workerId,
    runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
      settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } }));
  assert.equal(claimed.envelope.runId, runId);
  const claim = { workerId, claimGeneration: claimed.claimGeneration };
  const now = clock.now().toISOString();
  const owner = { workerId, claimedAt: now, heartbeatAt: now };
  const validating = requireLifecycleApplied(service.workerTransition({ commandId: randomUUID(), runId, claim,
    expectedVersion: claimed.version, lifecycle: { ...owner, state: "validating" } }));
  const run = requireLifecycleApplied(service.workerTransition({ commandId: randomUUID(), runId, claim,
    expectedVersion: validating.version, lifecycle: { ...owner, state: "running", currentNodeId: "crm-dates" } }));
  const [invocation] = database.authority.lifecycleJournal.listDelegationInvocations(f.root.envelope.runId);
  assert.ok(invocation);
  return { database, clock, service, run, acquisition, invocation, path: f.path, root: f.stateRoot,
    machine: profile.machine, admission: profile.admission, lock: profile.lifetime,
    recoveryRequest: { commandId: randomUUID(), runId, claim, expectedVersion: run.version, now },
    async closeController() {
      await f.deps.sessions.closeAll("worker-stop");
      detachBoundFixtureWorkers(database);
      f.closeDatabase();
      await profile.closeController();
    } };
}

it.each(["authenticated home", "child workflow", "unrelated home", "missing manifest", "changed child creation"] as const)(
  "reopens a delegated interrupted save with %s", async history => {
    const f = await delegatedSave();
    const { parked, intent, attempt } = await stageEarlierCrash(DatabaseSync, f);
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
    assert.deepEqual(result.run, parked);
    assert.deepEqual(result.intents, [proved ? interruptedIntent(intent, now) : intent]);
    assert.deepEqual(result.attempts, [proved ? interruptedAttempt(attempt, now) : attempt]);
    assert.deepEqual(result.receipts, []);
    assert.deepEqual(result.confirmations, []);
    assert.deepEqual(result.warnings.map(note => note.links), proved ? [] : [[{ kind: "run", runId }]]);
  });
