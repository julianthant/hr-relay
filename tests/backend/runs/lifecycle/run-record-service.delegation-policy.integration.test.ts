import { recordHistoricalRecover } from "../../../support/helpers/backend/record-historical-recover.js";
import * as commandRows from "../../../../src/backend/storage/sqlite/command-record-row.js";
import { withBoundRunConfigFingerprint } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { runClaim, type RunRecord } from "../../../../src/models/run/record.js";
import assert from "node:assert/strict";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../../../src/models/failures/error-catalog.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { workerRunLifecyclePort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { delegatedCandidateEligible } from "../../../../src/backend/runs/lifecycle/run-claim-admission.js";
import { authenticateDescendantHome } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { createDurableChildRunExecutor } from "../../../../src/backend/runtime/execution/durable-child-executor.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { RunResultRecordSchema, terminalEvidenceResult } from "../../../../src/models/run/result.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { plan1Stores, plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { testAdmittedWorker, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { createProfileRegistry } from "../../../../src/backend/profiles/registry.js";
import { createDelegationFixture, terminal } from "../../../support/helpers/backend/delegation-policy-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

function exitWorker(f: Awaited<ReturnType<typeof createDelegationFixture>>, workerId: string): void {
  reconcileExitedWorker({ machine: f.profile.machine, admission: f.profile.admission, database: f.database, clock: f.clock,
    lifecycle: f.execution.lifecycle, lock: parentLock(f), workerId });
}

function parentLock(f: Awaited<ReturnType<typeof createDelegationFixture>>): RuntimeLifetimeLock {
  const lock = f.profile.machine.lifetime; assert.ok(lock instanceof RuntimeLifetimeLock);
  return lock;
}

function interruptNextOwnedRun(f: Awaited<ReturnType<typeof createDelegationFixture>>, expected: RunRecord): RunRecord {
  const owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1);
  const active = f.database.authority.runtimeConfig.get(); assert.ok(active);
  const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
    workerId: owner.workerId, runtimeConfig: { generation: active.generation,
      settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint, configFingerprint: active.configFingerprint } });
  assert.ok(claimed.state === "applied" && "run" in claimed);
  assert.equal(claimed.run.envelope.runId, expected.envelope.runId);
  const interrupted = f.database.withAuthorityTransaction(repositories => repositories.runs.transition({
    runId: claimed.run.envelope.runId, expectedVersion: claimed.run.version, now: f.clock.now().toISOString(),
    claim: { workerId: owner.workerId, claimGeneration: claimed.run.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt: f.clock.now().toISOString() },
  }));
  assert.equal(interrupted.state, "applied"); assert.ok(interrupted.state === "applied");
  assert.equal(f.database.authority.runResults.get(expected.envelope.runId), undefined);
  return interrupted.run;
}

it("authenticates a genuine delegated child at claim and execution boundaries and refuses absent root session or manifests", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade" });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const root = f.currentRoot(), child = f.child();
  assert.ok(root.sessionId);
  const resolve = (workflow: string) => f.modules.find(module => module.descriptor.id === workflow)?.descriptor;
  const generation = f.database.getMeta().authorityGeneration;
  f.database.withAuthorityTransaction(repositories => {
    assert.equal(delegatedCandidateEligible(repositories, child, root.envelope.workflow, resolve), true);
    assert.equal(authenticateDescendantHome(repositories, child, root.envelope.workflow), true);
    const { sessionId: _sessionId, ...withoutSession } = root;
    const missingSession = { ...repositories, runs: { ...repositories.runs,
      get: (runId: string) => runId === root.envelope.runId ? withoutSession : repositories.runs.get(runId) } };
    assert.throws(() => delegatedCandidateEligible(missingSession, child, root.envelope.workflow, resolve),
      /delegation-root-start-authority-unavailable/u);
    assert.throws(() => authenticateDescendantHome(missingSession, child, root.envelope.workflow),
      /delegation-root-start-authority-unavailable/u);
    const missingManifest = { ...repositories, delegationManifests: { ...repositories.delegationManifests,
      listByParentRun: () => [] } };
    assert.throws(() => delegatedCandidateEligible(missingManifest, child, root.envelope.workflow, resolve),
      /delegation-group-incomplete/u);
    assert.throws(() => authenticateDescendantHome(missingManifest, child, root.envelope.workflow),
      /delegation-group-incomplete/u);
    const missingBoth = { ...missingSession, delegationManifests: missingManifest.delegationManifests };
    assert.throws(() => delegatedCandidateEligible(missingBoth, child, root.envelope.workflow, resolve),
      /delegation-root-start-authority-unavailable/u);
    assert.throws(() => authenticateDescendantHome(missingBoth, child, root.envelope.workflow),
      /delegation-root-start-authority-unavailable/u);
  });
  assert.equal(f.database.getMeta().authorityGeneration, generation);
  const completed = await f.execution.step(f.root, world.SIGNAL);
  assert.equal(completed.run.envelope.runId, child.envelope.runId);
  assert.equal(completed.outcome.state, "done");
});

it("authenticates each sibling issuance once during native child eligibility without mutating authority", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade", continuation: true });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const children = f.database.authority.runs.listChildren(f.root.envelope.runId);
  assert.equal(children.length, 2);
  const [invocation] = f.database.authority.lifecycleJournal.listDelegationInvocations(f.root.envelope.runId);
  assert.ok(invocation && children[0]);
  const reads = new Map<string, number>(children.map((_, index) => [lifecycleCommandId("delegation-child-create", {
    invocationCommandId: invocation.commandId, index,
  }), 0]));
  const generation = f.database.getMeta().authorityGeneration;
  const probe = vi.spyOn(commandRows,"commandFromRow");
  try {
    f.database.withAuthorityTransaction(repositories => {
      probe.mockClear();
      assert.equal(delegatedCandidateEligible(repositories, children[0], f.root.envelope.workflow,
        id => f.modules.find(module => module.descriptor.id === id)?.descriptor), true);
      for (const result of probe.mock.results) if (result.type === "return" && reads.has(result.value.commandId)) {
        reads.set(result.value.commandId,(reads.get(result.value.commandId) ?? 0) + 1);
      }
    });
  } finally { probe.mockRestore(); }
  assert.deepEqual([...reads.values()], [1, 1]);
  assert.equal(f.database.getMeta().authorityGeneration, generation);
});

it("retries only the failed member of a mixed group after equivalent runtime reactivation", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade", continuation: true });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const first = await f.execution.step(f.root, world.SIGNAL);
  const second = await f.execution.step(f.root, world.SIGNAL);
  assert.deepEqual([first.outcome.state, second.outcome.state].sort(), ["done", "failed"]);
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "failed");
  const failed = f.currentRoot();
  const children = f.database.authority.runs.listChildren(f.root.envelope.runId);
  assert.equal(children.length, 2);
  const doneChild = children.find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  const failedChild = children.find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  assert.ok(doneChild && failedChild);
  const active = f.database.authority.runtimeConfig.get(); assert.ok(active);
  const prior = f.database.authority.configSnapshots.get(active.configSnapshotId); assert.ok(prior);
  const configSnapshotId = randomUUID();
  f.database.withAuthorityTransaction(repositories => {
    repositories.configSnapshots.insert({ ...prior, configSnapshotId });
    repositories.runtimeConfig.activate({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
      configFingerprint: active.configFingerprint, activatedAt: f.clock.now().toISOString(), configSnapshotId });
  });
  const result = recordHistoricalRecover({ ...f, lifecycle: f.execution.lifecycle }, workflow => f.modules.find(module => module.descriptor.id === workflow)?.descriptor, { commandId: randomUUID(), family: "run", type: "recover-run", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } });
  assert.equal(result.state, "applied", JSON.stringify(result));
  assert.deepEqual(f.database.authority.runs.get(doneChild.envelope.runId), doneChild);
  const doneAttempts = f.database.authority.runs.listByItem({ workflow: doneChild.envelope.workflow, itemId: doneChild.envelope.itemId });
  const failedAttempts = f.database.authority.runs.listByItem({ workflow: failedChild.envelope.workflow, itemId: failedChild.envelope.itemId });
  assert.equal(doneAttempts.length, 1);
  assert.equal(failedAttempts.length, 2);
  const replacement = failedAttempts.find(run => run.envelope.runId !== failedChild.envelope.runId); assert.ok(replacement);
  assert.equal(replacement.envelope.retryOf, failedChild.envelope.runId);
  assert.equal(replacement.envelope.configSnapshotId, failedChild.envelope.configSnapshotId);
  assert.deepEqual(replacement.envelope.parent, failedChild.envelope.parent);
  const parentReplacement = f.database.authority.runs.listByItem({ workflow: failed.envelope.workflow, itemId: failed.envelope.itemId })
    .find(run => run.envelope.runId !== failed.envelope.runId); assert.ok(parentReplacement);
  const executed = await f.execution.step(parentReplacement, world.SIGNAL);
  assert.equal(executed.run.envelope.runId, replacement.envelope.runId);
  assert.equal(executed.outcome.state, "failed");
  assert.equal(f.database.authority.runs.listByItem({ workflow: doneChild.envelope.workflow, itemId: doneChild.envelope.itemId }).length, 1);
  assert.deepEqual(f.database.authority.runs.get(doneChild.envelope.runId), doneChild);
});

for (const parentOutcome of ["failed", "interrupted"] as const) it(`keeps exact child issuance valid when its ${parentOutcome} parent recovers then pauses and resumes before the child claim`, async () => {
  const calls = new Map<string, number>();
  const stores = plan1TransientFailureStores(input => calls.set(input.emplId, (calls.get(input.emplId) ?? 0) + 1));
  const f = await createDelegationFixture(world, { policy: "cascade", continuation: true, stores });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const outcomes = [await f.execution.step(f.root, world.SIGNAL), await f.execution.step(f.root, world.SIGNAL)];
  assert.deepEqual(outcomes.map(entry => entry.outcome.state).sort(), ["done", "failed"]);
  if (parentOutcome === "failed") assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "failed");
  else {
    interruptNextOwnedRun(f, f.currentRoot());
  }
  const failed = f.currentRoot();
  const doneChild = f.database.authority.runs.listChildren(failed.envelope.runId)
    .find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done"); assert.ok(doneChild);
  const completedCalls = calls.get("10800001"); assert.equal(completedCalls, 2);
  assert.equal(calls.get("10800002"), 1);
  const retry = recordHistoricalRecover({ ...f, lifecycle: f.execution.lifecycle }, workflow => f.modules.find(module => module.descriptor.id === workflow)?.descriptor, { commandId: randomUUID(), family: "run", type: "recover-run", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } });
  assert.equal(retry.state, "applied", JSON.stringify(retry));
  let parent = f.database.authority.runs.listByItem({ workflow: failed.envelope.workflow, itemId: failed.envelope.itemId })
    .find(run => run.envelope.runId !== failed.envelope.runId); assert.ok(parent);
  const issuedVersion = parent.version;
  const issue = f.database.authority.lifecycleJournal.findContinuationIssue(parent.envelope.runId, issuedVersion); assert.ok(issue);
  const paused = f.execution.lifecycle.pause({ commandId: randomUUID(), runId: parent.envelope.runId, expectedVersion: parent.version });
  assert.ok(paused.state === "applied" || paused.state === "applied-already"); assert.ok("run" in paused);
  const resumed = f.execution.lifecycle.resumePaused({ commandId: randomUUID(), runId: parent.envelope.runId, expectedVersion: paused.run.version });
  assert.ok(resumed.state === "applied" || resumed.state === "applied-already"); assert.ok("run" in resumed);
  parent = resumed.run;
  const latest = f.database.authority.lifecycleJournal.findContinuationIssue(parent.envelope.runId); assert.ok(latest?.result.kind === "run");
  assert.ok(latest.result.appliedVersion > issuedVersion);
  assert.deepEqual(f.database.authority.lifecycleJournal.findContinuationIssue(parent.envelope.runId, issuedVersion), issue);
  const child = await f.execution.step(parent, world.SIGNAL);
  assert.equal(child.outcome.state, "done");
  assert.equal(child.run.envelope.parent?.runId, failed.envelope.runId);
  assert.notEqual(child.run.envelope.runId, doneChild.envelope.runId);
  const joined = await f.execution.step(parent, world.SIGNAL);
  assert.equal(joined.run.envelope.runId, parent.envelope.runId);
  assert.equal(joined.outcome.state, "done");
  assert.equal(calls.get("10800001"), completedCalls);
  assert.equal(calls.get("10800002"), 3);
  assert.deepEqual(f.database.authority.runs.get(doneChild.envelope.runId), doneChild);
  assert.equal(f.database.authority.runs.listByItem({ workflow: doneChild.envelope.workflow, itemId: doneChild.envelope.itemId }).length, 1);
});

async function executeAfterCompletedChild(f: Awaited<ReturnType<typeof createDelegationFixture>>, after: () => void) {
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "done");
  const owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1), runtime = f.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  await f.deps.sessions.closeAll("parked");
  const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
    workerId: owner.workerId, runtimeConfig: { generation: runtime.generation,
      settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok(claimed.state === "applied" || claimed.state === "applied-already");
  assert.ok("run" in claimed);
  assert.equal(claimed.run.envelope.runId, f.root.envelope.runId);
  return executeClaimedParent(f, claimed.run, after);
}

async function executeClaimedParent(f: Awaited<ReturnType<typeof createDelegationFixture>>, claimed: RunRecord, after: () => void) {
  const owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1);
  const descriptor = f.modules.find(module => module.descriptor.id === f.root.envelope.workflow)?.descriptor;
  assert.ok(descriptor);
  f.deps.sessions.configureExecution(descriptor.id, plan1Stores);
  const actual = createDurableChildRunExecutor({ authority: f.database,
    admission: { admitAndRelease: (context, plan) => f.execution.lifecycle.admitDelegation(context, plan) },
    resolveTarget: id => { const module = f.modules.find(module => module.descriptor.id === id); assert.ok(module); return module.descriptor; } });
  let observed = 0;
  const outcome = await withBoundRunConfigFingerprint(f.deps.sessions, FingerprintSchema.parse(claimed.envelope.configFingerprint),
    () => executeClaimedRun({ ...f.deps, descriptor, lifecycle: workerRunLifecyclePort(f.execution.lifecycle),
      childRuns: { async executeChildRuns(context) {
        const value = await actual.executeChildRuns(context);
        observed++;
        after();
        return value;
      } } }, { run: claimed, claim: { workerId: owner.workerId, claimGeneration: claimed.claimGeneration }, signal: world.SIGNAL }),
    { browserMode: claimed.envelope.browserMode, screenshotContext: { runId: claimed.envelope.runId,
      descriptorFingerprint: claimed.envelope.contractFingerprint,
      ...(claimed.envelope.captureBrowserScreenshots === undefined ? {} : { captureBrowserScreenshots: claimed.envelope.captureBrowserScreenshots }) } });
  assert.equal(observed, 1);
  return outcome;
}

it("requests cancellation on both a claimed anchor and claimed member without settling either", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade", unawaited: true });
  const parentOwner = testAdmittedWorker(f.database, f.clock, { path: f.path, workflow: f.root.envelope.workflow,
    poolIndex: 1, browserSystems: [] });
  const childOwner = testAdmittedWorker(f.database, f.clock, { path: f.path, workflow: f.root.envelope.workflow,
    poolIndex: 2, browserSystems: [] });
  await f.deps.sessions.closeAll("parked"); f.deps.sessions.releaseRunConfigFingerprint();
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const runtimeConfig = { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
    settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint };
  const parent = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
    workerId: parentOwner.workerId, runtimeConfig });
  assert.ok(parent.state === "applied" && "run" in parent);
  const outcome = await executeClaimedParent(f, parent.run, () => {
    const member = f.child();
    const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
      workerId: childOwner.workerId, runtimeConfig });
    assert.equal(claimed.state, "applied");
    assert.ok("run" in claimed);
    assert.equal(claimed.run.envelope.runId, member.envelope.runId);
    const cancelled = f.execution.kernel.execute(f.cancel());
    assert.equal(cancelled.state, "applied");
    for (const run of [f.root, member]) {
      const current = f.database.authority.runs.get(run.envelope.runId); assert.ok(current);
      assert.equal(current.cancelRequested, true);
      assert.notEqual(current.lifecycle.state, "terminal");
    }
    const requested = f.child();
    const childModule = f.modules.find(module => module.descriptor.id === requested.envelope.workflow);
    assert.ok(childModule);
    assert.equal(f.execution.lifecycle.terminalize({ kind: "cancelled", commandId: randomUUID(),
      runId: requested.envelope.runId, expectedVersion: requested.version,
      claim: { workerId: childOwner.workerId, claimGeneration: claimed.run.claimGeneration },
      endedAt: f.clock.now().toISOString() }, childModule.descriptor).state, "applied");
    terminal(f.child(), "cancelled");
  });
  assert.deepEqual(outcome, { state: "abandoned", runId: f.root.envelope.runId, reason: "cancelled" });
  terminal(f.currentRoot(), "cancelled");
});

it("freshly claims an independent queued child after its other physical parent's worker exits", async () => {
  const f = await createDelegationFixture(world, { policy: "independent", unawaited: true });
  const parentOwner = testAdmittedWorker(f.database, f.clock, { path: f.path, workflow: f.root.envelope.workflow,
    poolIndex: 1, browserSystems: [] });
  const childOwner = testAdmittedWorker(f.database, f.clock, { path: f.path, workflow: f.root.envelope.workflow,
    poolIndex: 2, browserSystems: [] });
  await f.deps.sessions.closeAll("parked"); f.deps.sessions.releaseRunConfigFingerprint();
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const runtimeConfig = { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
    settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint };
  const parent = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
    workerId: parentOwner.workerId, runtimeConfig });
  assert.ok(parent.state === "applied" && "run" in parent);
  let childClaim: { run: RunRecord; claim: { workerId: string; claimGeneration: number } } | undefined;
  const outcome = await executeClaimedParent(f, parent.run, () => {
    exitWorker(f, parentOwner.workerId);
    const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
      workerId: childOwner.workerId, runtimeConfig });
    assert.ok(claimed.state === "applied" && "run" in claimed);
    assert.equal(claimed.run.envelope.parent?.runId, f.root.envelope.runId);
    childClaim = { run: claimed.run, claim: { workerId: childOwner.workerId, claimGeneration: claimed.run.claimGeneration } };
    f.execution.lifecycle.assertCurrentExecution({ runId: childClaim.run.envelope.runId, claim: childClaim.claim });
    const generation = f.database.getMeta().authorityGeneration;
    assert.equal(f.execution.lifecycle.renewClaim({ commandId: randomUUID(), runId: childClaim.run.envelope.runId,
      claim: childClaim.claim }).state, "applied");
    assert.equal(f.database.getMeta().authorityGeneration, generation + 1);
    assert.equal(f.database.authority.runResults.get(childClaim.run.envelope.runId), undefined);
  });
  const failure = outcome.state === "failed" ? f.database.authority.failures.get(outcome.failureId) : undefined;
  const code = ErrorCatalogCodeSchema.safeParse(failure?.code);
  assert.deepEqual(outcome, { state: "abandoned", runId: f.root.envelope.runId, reason: "lost original execution claim" },
    new Error(failure === undefined ? undefined : JSON.stringify({ code: code.success ? code.data : "UNCLASSIFIED", codeSha256: sha256Hex(failure.code) })));
  assert.ok(childClaim);
  terminal(f.currentRoot(), "failed");
  f.execution.lifecycle.assertCurrentExecution({ runId: childClaim.run.envelope.runId, claim: childClaim.claim });
  const current = f.child();
  const cancelled = f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: current.envelope.runId, expectedVersion: current.version } });
  assert.equal(cancelled.state, "applied");
  const requested = f.child();
  assert.equal(requested.cancelRequested, true);
  const childModule = f.modules.find(({ descriptor }) => descriptor.id === requested.envelope.workflow);
  assert.ok(childModule);
  assert.equal(f.execution.lifecycle.terminalize({ kind: "cancelled", commandId: randomUUID(), runId: requested.envelope.runId,
    expectedVersion: requested.version, claim: childClaim.claim, endedAt: f.clock.now().toISOString() }, childModule.descriptor).state, "applied");
  terminal(f.child(), "cancelled");
  assert.equal(f.database.authority.runs.listChildren(f.root.envelope.runId).length, 1);
  assert.equal(f.database.authority.writeIntents.listByRun(f.root.envelope.runId).length, 0);
});

for (const policy of ["cascade", "independent"] as const) {
  it(`fences the actual parent after child await when its worker exits with ${policy} policy`, async () => {
    const f = await createDelegationFixture(world, { policy });
    let retained: RunRecord | undefined;
    let childResult: ReturnType<typeof f.database.authority.runResults.get>;
    const outcome = await executeAfterCompletedChild(f, () => {
      retained = f.currentRoot();
      childResult = f.database.authority.runResults.get(f.child().envelope.runId);
      assert.ok(childResult);
      exitWorker(f, testWorkerLifetime(f.database, f.root.envelope.workflow, 1).workerId);
    });
    assert.deepEqual(outcome, { state: "abandoned", runId: f.root.envelope.runId, reason: "lost original execution claim" });
    assert.ok(retained);
    terminal(f.currentRoot(), "failed");
    assert.equal(f.currentRoot().claimGeneration, retained.claimGeneration);
    const evidence = terminalEvidenceResult(RunResultRecordSchema.parse(f.database.authority.runResults.get(f.root.envelope.runId)));
    assert.equal(evidence?.kind, "failed-evidence");
    const held = runClaim(retained); assert.ok(held);
    assert.deepEqual(evidence.authorization.claim, { workerId: held.workerId, claimGeneration: held.claimGeneration });
    assert.deepEqual(f.database.authority.runResults.get(f.child().envelope.runId), childResult);
    assert.equal(f.database.authority.runs.listChildren(f.root.envelope.runId).length, 1);
    assert.equal(f.database.authority.writeIntents.listByRun(f.root.envelope.runId).length, 0);
  });
}

it("refuses the real child return after its registered profile session epoch advances", async () => {
  const f = await createDelegationFixture(world, { policy: "independent" });
  const registry = createProfileRegistry(f.profile.machine);
  const initial = registry.read();
  let retained: RunRecord | undefined;
  let childResult: ReturnType<typeof f.database.authority.runResults.get>;
  let observed = 0;
  let owner: ReturnType<typeof testWorkerLifetime> | undefined;
  let childId: string | undefined;
  await assert.rejects(executeAfterCompletedChild(f, () => {
    retained = f.currentRoot();
    owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1);
    childId = f.child().envelope.runId;
    childResult = f.database.authority.runResults.get(f.child().envelope.runId);
    assert.ok(childResult);
    observed++;
    assert.equal(registry.advanceSession(null), initial.sessionGeneration + 1);
  }), /profile-storage-claim-generation-changed/u);
  assert.equal(observed, 1);
  assert.ok(retained);
  assert.ok(owner);
  assert.ok(childId);
  assert.equal(registry.read().activeProfileId, null);
  assert.equal(registry.read().sessionGeneration, initial.sessionGeneration + 1);
  const retainedRun = retained, retainedOwner = owner;
  assert.throws(() => f.execution.lifecycle.assertCurrentExecution({ runId: retainedRun.envelope.runId,
    claim: { workerId: retainedOwner.workerId, claimGeneration: retainedRun.claimGeneration } }), /profile-storage-claim-generation-changed/u);
  const database = f.profile.renewAfterSessionChange(f.database, f.clock);
  f.replaceClosedDatabase(database);
  const currentRoot = () => { const run = database.authority.runs.get(f.root.envelope.runId); assert.ok(run); return run; };
  const lifecycle = canonicalChildExecution(f.deps, database, f.path,
    id => f.modules.find(module => module.descriptor.id === id)?.descriptor).lifecycle;
  assert.deepEqual(currentRoot(), retained);
  assert.equal(database.authority.runResults.get(f.root.envelope.runId), undefined);
  assert.deepEqual(database.authority.runResults.get(childId), childResult);
  assert.equal(database.authority.runs.listChildren(f.root.envelope.runId).length, 1);
  assert.equal(database.authority.writeIntents.listByRun(f.root.envelope.runId).length, 0);
  assert.equal(lifecycle.recoverCrash({ commandId: randomUUID(), runId: retainedRun.envelope.runId, expectedVersion: retainedRun.version,
    claim: { workerId: retainedOwner.workerId, claimGeneration: retainedRun.claimGeneration }, now: f.clock.now().toISOString() },
  parentLock(f)).state, "applied");
  terminal(currentRoot(), "failed");
  assert.deepEqual(database.authority.runResults.get(childId), childResult);
  assert.equal(registry.read().activeProfileId, f.profile.admission.profileBinding.profileId);
});

for (const policy of ["cascade", "independent"] as const) {
  it(`authenticates actual operator cancellation with the authored ${policy} child policy`, async () => {
    const f = await createDelegationFixture(world, { policy });
    assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
    const originalChild = f.child(), source = f.cancel();
    assert.equal(originalChild.lifecycle.state, "queued");
    const owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1);
    const applied = f.execution.kernel.execute(source);
    assert.equal(applied.state, "applied");
    assert.equal(f.execution.kernel.execute(source).state, "already-applied");
    assert.equal(f.currentRoot().lifecycle.state, "terminal");
    terminal(f.currentRoot(), "cancelled");
    if (policy === "cascade") {
      const child = f.child();
      assert.ok(child.lifecycle.state === "terminal" && child.lifecycle.outcome === "cancelled");
      assert.equal(f.database.authority.runResults.get(child.envelope.runId)?.runId, child.envelope.runId);
      assert.ok(applied.state === "applied");
      assert.equal(applied.affectedTargets.length, 2);
    } else {
      assert.equal(f.child().lifecycle.state, "queued");
      const continued = await f.execution.step(f.root, world.SIGNAL);
      assert.equal(continued.run.envelope.runId, originalChild.envelope.runId);
      assert.equal(continued.claim.workerId, owner.workerId);
      assert.equal(continued.outcome.state, "done");
      terminal(f.child(), "done");
      terminal(f.currentRoot(), "cancelled");
      assert.ok(applied.state === "applied");
      assert.equal(applied.affectedTargets.length, 1);
    }
  });
}

it("refuses a retained pending cancellation source without the actual canonical dispatch scope", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade" });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const child = f.child(), request = f.cancel();
  f.database.withAuthorityTransaction(repositories => { repositories.commands.insert(request); });
  const generation = f.database.getMeta().authorityGeneration;
  assert.throws(() => f.execution.lifecycle.transition({
    commandId: lifecycleCommandId("operator-cancel", { commandId: request.commandId, runId: child.envelope.runId }),
    runId: child.envelope.runId, expectedVersion: child.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() },
    cancellationSource: { commandId: request.commandId, rootRunId: f.root.envelope.runId },
  }), /canonical-run-command-scope-unavailable/u);
  assert.equal(f.database.getMeta().authorityGeneration, generation);
  assert.equal(f.child().version, child.version);
  assert.equal(f.database.authority.commandAudits.findByCommand(request.commandId), undefined);
  assert.equal(f.database.authority.runResults.get(child.envelope.runId), undefined);
});

it("refuses a real awaited child outcome after canonical cancellation revokes the original parent claim", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade" });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const completed = await f.execution.step(f.root, world.SIGNAL);
  assert.equal(completed.outcome.state, "done");
  const childResult = f.database.authority.runResults.get(f.child().envelope.runId);
  assert.ok(childResult);
  const owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1), runtime = f.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  await f.deps.sessions.closeAll("parked");
  const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
    workerId: owner.workerId, runtimeConfig: { generation: runtime.generation,
      settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok(claimed.state === "applied" || claimed.state === "applied-already");
  assert.ok("run" in claimed);
  assert.equal(claimed.run.envelope.runId, f.root.envelope.runId);
  const descriptor = f.modules.find(module => module.descriptor.id === f.root.envelope.workflow)?.descriptor;
  assert.ok(descriptor);
  f.deps.sessions.configureExecution(descriptor.id, plan1Stores);
  const actual = createDurableChildRunExecutor({ authority: f.database,
    admission: { admitAndRelease: (context, plan) => f.execution.lifecycle.admitDelegation(context, plan) },
    resolveTarget: id => { const module = f.modules.find(module => module.descriptor.id === id); assert.ok(module); return module.descriptor; } });
  let observed = 0;
  const outcome = await withBoundRunConfigFingerprint(f.deps.sessions, FingerprintSchema.parse(claimed.run.envelope.configFingerprint),
    () => executeClaimedRun({ ...f.deps, descriptor, lifecycle: workerRunLifecyclePort(f.execution.lifecycle),
    childRuns: { async executeChildRuns(context) {
      const value = await actual.executeChildRuns(context);
      observed++;
      assert.equal(f.execution.kernel.execute(f.cancel()).state, "applied");
      return value;
    } } }, { run: claimed.run, claim: { workerId: owner.workerId, claimGeneration: claimed.run.claimGeneration },
      signal: world.SIGNAL }), { browserMode: claimed.run.envelope.browserMode, screenshotContext: {
      runId: claimed.run.envelope.runId, descriptorFingerprint: claimed.run.envelope.contractFingerprint,
      ...(claimed.run.envelope.captureBrowserScreenshots === undefined ? {} : { captureBrowserScreenshots: claimed.run.envelope.captureBrowserScreenshots }),
    } });
  assert.deepEqual(outcome, { state: "abandoned", runId: f.root.envelope.runId, reason: "cancelled" });
  assert.equal(observed, 1);
  terminal(f.currentRoot(), "cancelled");
  const result = f.database.authority.runResults.get(f.root.envelope.runId);
  assert.ok(result);
  const evidence = terminalEvidenceResult(result);
  assert.ok(evidence?.kind === "lifecycle-evidence");
  assert.equal(evidence.outcome, "cancelled");
  assert.deepEqual(f.database.authority.runResults.get(f.child().envelope.runId), childResult);
  assert.equal(f.database.authority.runs.listChildren(f.root.envelope.runId).length, 1);
  assert.equal(f.database.authority.writeIntents.listByRun(f.root.envelope.runId).length, 0);
});

it("refuses a truly interrupted child without inventing a terminal result or replacing completed siblings", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade", continuation: true });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const first = await f.execution.step(f.root, world.SIGNAL); assert.equal(first.outcome.state, "done");
  const done = f.database.authority.runs.get(first.run.envelope.runId); assert.ok(done);
  const child = f.database.authority.runs.listChildren(f.root.envelope.runId).find(run => run.lifecycle.state === "queued"); assert.ok(child);
  const source = interruptNextOwnedRun(f, child);
  const before = f.database.authority.runs.listByWorkflow(source.envelope.workflow), parent = f.currentRoot();
  const result = recordHistoricalRecover({ ...f, lifecycle: f.execution.lifecycle }, workflow => f.modules.find(module => module.descriptor.id === workflow)?.descriptor, { commandId: randomUUID(), family: "run", type: "recover-run", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: source.envelope.runId, expectedVersion: source.version } });
  assert.ok(result.state === "rejected"); assert.equal(result.code, "RUN_CONTINUATION_REFUSED");
  assert.equal(result.message, ERROR_CATALOG.RUN_CONTINUATION_REFUSED.text);
  assert.deepEqual(f.database.authority.runs.listByWorkflow(source.envelope.workflow), before);
  assert.deepEqual(f.database.authority.runs.get(done.envelope.runId), done);
  assert.equal(f.database.authority.runResults.get(child.envelope.runId), undefined);
  assert.equal(f.database.authority.runs.listByItem({ workflow: child.envelope.workflow, itemId: child.envelope.itemId }).length, 1);
  assert.deepEqual(f.currentRoot(), parent);
});

it("returns a typed refusal and rolls back parent recovery when a failed child item has independent active work", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade", continuation: true });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const members = [await f.execution.step(f.root, world.SIGNAL), await f.execution.step(f.root, world.SIGNAL)];
  assert.deepEqual(members.map(member => member.outcome.state).sort(), ["done", "failed"]);
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "failed");
  const source = f.currentRoot(), children = f.database.authority.runs.listChildren(source.envelope.runId);
  const failed = children.find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"); assert.ok(failed);
  const descriptor = f.modules.find(module => module.descriptor.id === failed.envelope.workflow)?.descriptor; assert.ok(descriptor);
  const independent = f.execution.start(descriptor, failed.input.parsed.value, { dryRun: false });
  assert.equal(independent.envelope.itemId, failed.envelope.itemId); assert.equal(independent.envelope.parent, undefined);
  const before = f.modules.map(module => f.database.authority.runs.listByWorkflow(module.descriptor.id));
  const result = recordHistoricalRecover({ ...f, lifecycle: f.execution.lifecycle }, workflow => f.modules.find(module => module.descriptor.id === workflow)?.descriptor, { commandId: randomUUID(), family: "run", type: "recover-run", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: source.envelope.runId, expectedVersion: source.version } });
  assert.ok(result.state === "rejected"); assert.equal(result.code, "RUN_CONTINUATION_REFUSED");
  assert.equal(result.message, ERROR_CATALOG.RUN_CONTINUATION_REFUSED.text);
  assert.deepEqual(f.modules.map(module => f.database.authority.runs.listByWorkflow(module.descriptor.id)), before);
  assert.deepEqual(f.database.authority.runs.listChildren(source.envelope.runId), children);
  assert.deepEqual(f.currentRoot(), source);
});
