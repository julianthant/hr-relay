import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { childPolicyModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

it("settles a queued cancellation after a child crash in its own claim pass, so the next run's refused preparation cannot roll it back", async () => {
  const { root: { descriptor }, modules } = childPolicyModules("cascade");
  const h = await world.executorHarness({ descriptor, stores: plan1Stores });
  const { database, clock, path, profile } = h.authority;
  const execution = canonicalChildExecution(h.deps, database, path, id => modules.find(module => module.descriptor.id === id)?.descriptor);
  const { lifecycle } = execution;
  const root = execution.start(descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });
  assert.equal((await execution.step(root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const workerId = testWorkerLifetime(database, descriptor.id, 1).workerId;
  const active = database.authority.runtimeConfig.get(); assert.ok(active);
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  const claim = (prepare?: Parameters<typeof lifecycle.claimNext>[1]) => lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId,
    runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } }, prepare);
  const child = requireLifecycleApplied(claim());
  assert.equal(child.envelope.parent?.runId, root.envelope.runId);
  const queuedParent = database.authority.runs.get(root.envelope.runId); assert.ok(queuedParent);
  const now = clock.now().toISOString();
  assert.equal(execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: now, target: { runId: root.envelope.runId, expectedVersion: queuedParent.version } }).state, "applied");
  assert.equal(database.authority.runs.get(root.envelope.runId)?.cancelRequested, true);

  const requested = database.authority.runs.get(child.envelope.runId); assert.ok(requested?.cancelRequested);
  const lock = profile.machine.lifetime; assert.ok(lock instanceof RuntimeLifetimeLock);
  requireLifecycleApplied(lifecycle.recoverCrash({ commandId: randomUUID(), runId: child.envelope.runId, expectedVersion: requested.version,
    claim: { workerId, claimGeneration: child.claimGeneration }, now }, lock));
  const next = execution.start(descriptor, { emplId: "10800001", text: "next", mode: "ok" }, { dryRun: false });
  const prepared: string[] = [];
  const refusePreparation = (run: { envelope: { runId: string } }): never => { prepared.push(run.envelope.runId); throw new Error("next-run-preparation-refused"); };
  assert.deepEqual(database.withAuthorityTransaction(() => claim(refusePreparation)),
    { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  assert.deepEqual(prepared, [], "cancelled work must not enter preparation");
  assert.throws(() => database.withAuthorityTransaction(() => claim(refusePreparation)), /next-run-preparation-refused/);
  assert.deepEqual(prepared, [next.envelope.runId]);
  const settled = database.authority.runs.get(root.envelope.runId);
  assert.deepEqual(settled?.lifecycle, { state: "terminal", outcome: "cancelled", endedAt: now });
  assert.equal(settled?.claimGeneration, queuedParent.claimGeneration);
  assert.equal(requireLifecycleApplied(claim()).envelope.runId, next.envelope.runId);
});
