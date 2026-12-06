import assert from "node:assert/strict";
import { afterAll, afterEach, it } from "vitest";
import { runClaim } from "../../../../src/models/run/record.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { plan1Leaf, plan1Parent, plan1Stores, plan1Workflows } from "../../../support/fixtures/plan1-operation-workflows.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { workflowProjections } from "../../../../src/workflow-kit/workflow.js";
import type { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import { childSettledReviewModules, childSettledReviewRoot } from "../../../support/fixtures/child-execution-workflows.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const { executorHarness, SIGNAL, cleanup } = createRunExecutorTestWorld(profiles.create);
afterEach(cleanup);

/** The worker heartbeat renews the claim on its own timer, so it can land while the join's diagnostics flush is awaited. */
function heartbeatDuringFlush(database: AuthorityDatabase, clock: Clock, workflow: string) {
  let renewals = 0;
  const failures: unknown[] = [];
  const flush = async (): Promise<void> => {
    await Promise.resolve();
    try {
      for (const run of database.authority.runs.listByWorkflow(workflow)) {
        const claim = runClaim(run);
        if (claim === undefined) continue;
        assert.equal(database.authority.runs.renewClaim({ runId: run.envelope.runId,
          claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now: clock.now().toISOString() }).state, "renewed");
        renewals += 1;
      }
    } catch (error) { failures.push(error); throw error; }
  };
  return { diagnostics: { flush, log: { warn: () => undefined } }, failures, renewals: () => renewals };
}

it("joins settled children when a claim heartbeat renews the parent during the settlement diagnostics flush", async () => {
  const harness = await executorHarness({ descriptor: plan1Parent.descriptor, stores: plan1Stores });
  const { database, path, clock } = harness.authority;
  const heartbeat = heartbeatDuringFlush(database, clock, plan1Parent.descriptor.id);
  const canonical = canonicalChildExecution(harness.deps, database, path, id => plan1Workflows.find(workflow => workflow.descriptor.id === id)?.descriptor,
    undefined, { diagnostics: heartbeat.diagnostics });
  const root = canonical.start(plan1Parent.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });

  const outcome = await canonical.execute(root, SIGNAL);

  assert.deepEqual(heartbeat.failures, []);
  const run = outcome.run;
  assert.ok(run?.lifecycle.state === "terminal", JSON.stringify(run?.lifecycle));
  assert.equal(run.lifecycle.outcome, "done", JSON.stringify(database.authority.failures.get(run.lifecycle.failureId ?? "")));
  assert.ok(heartbeat.renewals() > 0, "the parent's claim was renewed during a join flush");
});

it("reaches the review gate after a worker exit interrupts a claimed child and the parent resumes with a heartbeat during its join flush", async () => {
  const harness = await executorHarness({ descriptor: childSettledReviewRoot.descriptor, stores: plan1Stores });
  const { database, path, clock, profile } = harness.authority;
  const heartbeat = heartbeatDuringFlush(database, clock, childSettledReviewRoot.descriptor.id);
  const canonical = canonicalChildExecution(harness.deps, database, path, id => childSettledReviewModules.modules.find(module => module.descriptor.id === id)?.descriptor,
    undefined, { diagnostics: heartbeat.diagnostics });
  const root = canonical.start(childSettledReviewRoot.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });
  assert.equal((await canonical.step(root, SIGNAL)).outcome.state, "yielded-delegation");
  const [child] = database.authority.runs.listChildren(root.envelope.runId);
  assert.ok(child?.lifecycle.state === "queued");
  // A worker claims the child and exits before settling it; recovery then fails that claim, as the copy's crashed lookups were.
  const crashed = testAdmittedWorker(database, clock, { path, workflow: child.envelope.workflow, poolIndex: 1, browserSystems: workflowProjections(plan1Leaf.descriptor).systems });
  const claimed = database.authority.runs.claimNext({ workflow: child.envelope.workflow, workerId: crashed.workerId, now: clock.now().toISOString() });
  assert.ok(claimed.state === "claimed");
  assert.equal(claimed.run.envelope.runId, child.envelope.runId);
  const lock = profile.machine.lifetime; assert.ok(lock instanceof RuntimeLifetimeLock);
  reconcileExitedWorker({ machine: profile.machine, admission: profile.admission, database, clock, lifecycle: canonical.lifecycle, lock, workerId: crashed.workerId });
  const interrupted = database.authority.runs.get(child.envelope.runId);
  assert.ok(interrupted?.lifecycle.state === "terminal" && interrupted.lifecycle.outcome === "failed");
  assert.equal(database.authority.failures.listByRun(child.envelope.runId)[0]?.code, "RUN_INTERRUPTED_BY_CRASH");

  const parked = await canonical.execute(root, SIGNAL);

  assert.deepEqual(heartbeat.failures, []);
  assert.ok(parked.run?.lifecycle.state === "parked-gate", JSON.stringify(database.authority.failures.listByRun(root.envelope.runId).map(failure => failure.summary)));
  assert.equal(parked.run.lifecycle.gateId, "review");
  assert.ok(heartbeat.renewals() > 0, "the parent's claim was renewed during the join flush");
});
