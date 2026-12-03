import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, vi } from "vitest";
import { ZodError } from "zod";
import { RunRecordService, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { withCanonicalRunCommandScope } from "../../../../src/backend/storage/sqlite/command-record-row.js";
import { RunContinuationRefusedError } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { runClaim, type RunRecord } from "../../../../src/models/run/record.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { childContinuationModules, childContinuationRoot } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { testAdmittedWorker, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { failedSourceReadDescriptor, sourceBoundReadStores } from "../../../support/fixtures/source-bound-read-fixtures.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";
import { attemptingOwnedWrite } from "../../../support/helpers/backend/worker-lifetime-world.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";

const world = createRunRecordServiceTestWorld();
afterEach(world.cleanup);
const executor = createRunExecutorTestWorld();
afterEach(executor.cleanup);
type Fixture = Awaited<ReturnType<typeof world.fixture>>;
type Authority = Pick<Fixture, "database" | "clock">;
const descriptor = personLookupDescriptor;
const target = (run: RunRecord) => ({ runId: run.envelope.runId, expectedVersion: run.version });
const refused = (reason: string) => ({ state: "refused", refusal: { reason } });
const conflict = (currentVersion: number) => ({ state: "refused", refusal: { reason: "conflict", currentVersion } });

function create(f: Fixture, overrides: Partial<Fixture["request"]> = {}) {
  return world.created(f.service, { ...f.request, commandId: randomUUID(),
    descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint, ...overrides });
}

function cancel(f: Fixture, run: RunRecord) {
  return requireLifecycleApplied(f.service.transition({ commandId: randomUUID(), ...target(run),
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() } }));
}

function remove(f: Fixture, run: RunRecord) {
  const result = f.service.delete({ commandId: randomUUID(), ...target(run) });
  assert.ok(result.state === "deleted" && "tombstones" in result);
  const tombstone = result.tombstones[0];
  assert.ok(tombstone);
  return tombstone;
}

function retryRequest(f: Fixture, run: RunRecord) {
  return { commandId: randomUUID(), ...target(run), runtimeConfig: f.runtimeConfig };
}

function sourceCommand(f: Authority, source: { runId: string; expectedVersion: number }, type: "recover-run" | "retry" = "recover-run") {
  const command = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type, target: source });
  f.database.withAuthorityTransaction(({ commands }) => commands.insert(command));
  const request = { commandId: lifecycleCommandId(`operator-${type}`, command.commandId),
    sourceCommandId: command.commandId, ...source, runtimeConfig: selectRunRuntime(f.database.authority) };
  const invoke = <Result extends object>(work: () => Result) =>
    f.database.withAuthorityTransaction(repositories => withCanonicalRunCommandScope(repositories, command, work));
  return { request, invoke };
}

function interrupt(f: Authority, running: RunRecord) {
  const held = runClaim(running);
  assert.ok(held);
  const claim = { workerId: held.workerId, claimGeneration: held.claimGeneration };
  const now = f.clock.now().toISOString();
  const result = f.database.authority.runs.transition({ ...target(running), claim, now,
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now } });
  assert.equal(result.state, "applied");
  return { run: result.run, claim };
}

function activateDifferentConfig(f: Authority) {
  const runtime = selectRunRuntime(f.database.authority);
  const prior = f.database.authority.runtimeConfig.get();
  assert.ok(prior);
  const previous = f.database.authority.configSnapshots.get(prior.configSnapshotId);
  assert.ok(previous);
  const config = { ...previous.config, timeouts: { ...previous.config.timeouts, taskMs: previous.config.timeouts.taskMs + 1000 } };
  const configSnapshotId = randomUUID(), fingerprint = sha256Hex(canonicalJsonStringify(config));
  assert.notEqual(fingerprint, runtime.configFingerprint);
  f.database.withAuthorityTransaction(({ configSnapshots, runtimeConfig }) => {
    configSnapshots.insert({ ...previous, config, fingerprint, configSnapshotId });
    runtimeConfig.activate({ settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint,
      configSnapshotId, configFingerprint: fingerprint, activatedAt: f.clock.now().toISOString() });
  });
}

function withRefusedRepositoryTransition(f: Fixture, run: RunRecord, check: () => void) {
  const transact = f.database.withAuthorityTransaction.bind(f.database);
  const fault = vi.spyOn(f.database, "withAuthorityTransaction").mockImplementationOnce(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transact(repositories => work({ ...repositories, runs: {
      ...repositories.runs,
      transition: () => ({ state: "conflict", currentVersion: PositiveIntSchema.parse(run.version + 1),
        currentState: run.lifecycle.state, message: "Run version changed at write admission" }),
    } })));
  try {
    check();
  } finally {
    fault.mockRestore();
  }
}

async function delegatedFixture() {
  const rootDescriptor = childContinuationRoot.descriptor;
  bindWorkflowDelegationTargets(childContinuationModules.map(module => module.descriptor));
  const h = await executor.executorHarness({ descriptor: rootDescriptor, stores: plan1Stores });
  const f = h.authority;
  const resolve = (workflowId: string) => childContinuationModules.find(module => module.descriptor.id === workflowId)?.descriptor;
  const execution = canonicalChildExecution(h.deps, f.database, f.path, resolve);
  const root = execution.start(rootDescriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });
  assert.equal((await execution.step(root, executor.SIGNAL)).outcome.state, "yielded-delegation");
  return { ...f, execution, root, resolve };
}

function withoutEffects(f: Authority, commandId: string, check: () => void) {
  const before = f.database.getMeta().authorityGeneration;
  const journal = f.database.authority.lifecycleJournal;
  const command = journal.getCommand(commandId);
  const audit = journal.findAuditByCommand(commandId);
  check();
  assert.equal(f.database.getMeta().authorityGeneration, before);
  assert.deepEqual(journal.getCommand(commandId), command);
  assert.deepEqual(journal.findAuditByCommand(commandId), audit);
}

function malformedVersion(error: unknown) {
  assert.ok(error instanceof ZodError);
  assert.deepEqual(error.issues.map(issue => issue.path), [["expectedVersion"]]);
  return true;
}

describe("requeue", () => {
  it("rejects a string expected version before changing authority", async () => {
    const f = await world.fixture(), run = create(f);
    const request = { commandId: randomUUID(), ...target(run), expectedVersion: "1", cause: "recovery" };
    withoutEffects(f, request.commandId, () => assert.throws(() => f.service.requeue(request), malformedVersion));
  });

  it("refuses a command ID already used by a different lifecycle operation", async () => {
    const f = await world.fixture(), run = world.created(f.service, f.request);
    const request = { commandId: f.request.commandId, ...target(run), cause: "recovery" };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.requeue(request), refused("replay-divergent")));
  });

  it.each(["absent", "deleted"] as const)("returns the %s run existence result", async state => {
    const f = await world.fixture(), run = cancel(f, create(f));
    const source = state === "absent" ? { ...target(run), runId: randomUUID() } : target(run);
    const expected = state === "absent" ? { state, runId: source.runId } : { state, tombstone: remove(f, run) };
    const request = { commandId: randomUUID(), ...source, cause: "recovery" };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.requeue(request), expected));
  });

  it("refuses a stale run version before examining the state", async () => {
    const f = await world.fixture(), run = cancel(f, create(f));
    const request = { commandId: randomUUID(), ...target(run), expectedVersion: run.version - 1, cause: "recovery" };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.requeue(request), conflict(run.version)));
  });

  it("refuses a superseded claim generation at the current run version", async () => {
    const f = await world.fixture(), run = world.runningRun(f.service, f.request, f.runtimeConfig);
    const claim = runClaim(run);
    assert.ok(claim);
    const request = { commandId: randomUUID(), ...target(run), cause: "recovery",
      claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration + 1 } };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.requeue(request), refused("lost")));
  });

  it("refuses to requeue a terminal cancelled run", async () => {
    const f = await world.fixture(), run = cancel(f, create(f));
    const request = { commandId: randomUUID(), ...target(run), cause: "recovery" };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.requeue(request), {
      state: "refused", refusal: { reason: "illegal-transition", from: "terminal", to: "queued",
        message: "only an owned or terminal interrupted run may be requeued" },
    }));
  });

  it("refuses a released fence on an interrupted run and requeues it without the fence", async () => {
    const f = await world.fixture(), running = world.runningRun(f.service, f.request, f.runtimeConfig);
    const { run, claim } = interrupt(f, running);
    const request = { commandId: randomUUID(), ...target(run), cause: "recovery" };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.requeue({ ...request, claim }), refused("lost")));
    const outcome = f.service.requeue(request);
    assert.equal(outcome.state, "applied");
    const { run: queued } = outcome;
    assert.deepEqual(queued.envelope, run.envelope);
    assert.deepEqual(queued.lifecycle, { state: "queued", requeuedFrom: "recovery" });
    assert.equal(queued.version, run.version + 1);
  });

  it("reports the repository version when an unfenced requeue conflicts at write admission", async () => {
    const f = await world.fixture(), running = world.runningRun(f.service, f.request, f.runtimeConfig);
    const { run } = interrupt(f, running);
    const request = { commandId: randomUUID(), ...target(run), cause: "recovery" };
    withoutEffects(f, request.commandId, () => withRefusedRepositoryTransition(f, run, () =>
      assert.deepEqual(f.service.requeue(request), conflict(run.version + 1))));
  });

  it("refuses loss of the claim while parking an unfinished write", async () => {
    const f = await world.fixture(), run = world.runningRun(f.service, f.request, f.runtimeConfig);
    const intent = await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, run);
    const claim = runClaim(run);
    assert.ok(claim);
    const request = { commandId: randomUUID(), ...target(run), cause: "recovery",
      claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration } };
    withoutEffects(f, request.commandId, () => withRefusedRepositoryTransition(f, run, () =>
      assert.deepEqual(f.service.requeue(request), refused("lost"))));
    assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), intent);
  });

  it("requires recovery without parking a claimed attempt behind an earlier unfinished write", async () => {
    const f = await world.fixture(), earlier = world.runningRun(f.service, f.request, f.runtimeConfig);
    const later = create(f);
    assert.equal(later.envelope.itemId, earlier.envelope.itemId);
    const { member } = testAdmittedWorker(f.database, f.clock, {
      path: syntheticDatabasePath(f.database), workflow: descriptor.id, poolIndex: 2, browserSystems: [],
    });
    const run = requireLifecycleApplied(f.service.claimNext({ commandId: randomUUID(), workflow: descriptor.id,
      workerId: member.workerId, runtimeConfig: f.runtimeConfig }));
    assert.equal(run.envelope.runId, later.envelope.runId);
    const intent = await attemptingOwnedWrite({ database: f.database, fence: async input => f.database.authority.writeIntents.fenceAttempt(input) }, earlier);
    const request = { commandId: randomUUID(), ...target(run), cause: "recovery",
      claim: { workerId: member.workerId, claimGeneration: run.claimGeneration } };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.requeue(request), {
      state: "recovery-required", run, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, parked: false,
      message: `run ${run.envelope.runId} has an unfinished attempting write intent ${intent.writeIntentId}; recovery must settle it before release`,
    }));
  });
});

describe("retry", () => {
  it("rejects a string expected version before changing authority", async () => {
    const f = await world.fixture(), run = cancel(f, create(f));
    const request = { ...retryRequest(f, run), expectedVersion: "2" };
    withoutEffects(f, request.commandId, () => assert.throws(() => f.service.retry(request, descriptor), malformedVersion));
  });

  it("refuses a command ID already used by a different lifecycle operation", async () => {
    const f = await world.fixture(), run = world.created(f.service, f.request);
    const request = { ...retryRequest(f, run), commandId: f.request.commandId };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.retry(request, descriptor), refused("replay-divergent")));
  });

  it("returns an absent source without enqueueing", async () => {
    const f = await world.fixture();
    const request = { commandId: randomUUID(), runId: randomUUID(), expectedVersion: 1, runtimeConfig: f.runtimeConfig };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.retry(request, descriptor),
      { state: "absent", runId: request.runId }));
  });

  it("refuses a stale source version", async () => {
    const f = await world.fixture(), run = cancel(f, create(f));
    const request = { ...retryRequest(f, run), expectedVersion: run.version - 1 };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.retry(request, descriptor), conflict(run.version)));
  });

  it("refuses a terminal source while admission is held", async () => {
    const f = await world.fixture(), run = cancel(f, create(f));
    f.database.authority.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: f.runtimeConfig.generation, reason: "shutdown" });
    const request = retryRequest(f, run);
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.retry(request, descriptor), refused("policy-refused")));
  });

  it("refuses a stale runtime claim token for a root source", async () => {
    const f = await world.fixture(), run = cancel(f, create(f));
    const request = { ...retryRequest(f, run), runtimeConfig: { ...f.runtimeConfig, generation: f.runtimeConfig.generation + 1 } };
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.retry(request, descriptor), refused("runtime-stale")));
  });

  it("refuses a successor when the item already has an active attempt", async () => {
    const f = await world.fixture(), source = cancel(f, create(f));
    const active = create(f);
    assert.equal(active.envelope.itemId, source.envelope.itemId);
    const request = retryRequest(f, source);
    withoutEffects(f, request.commandId, () => assert.deepEqual(f.service.retry(request, descriptor), refused("policy-refused")));
  });

  it.each(["tombstoned", "live"] as const)("refuses to mint the successor with a %s run ID", async state => {
    const f = await world.fixture(), source = cancel(f, create(f));
    const other = cancel(f, create(f, { matchKey: "occupied-id" }));
    if (state === "tombstoned") remove(f, other);
    const service = new RunRecordService({ database: f.database, clock: f.clock, ids: { uuid: () => other.envelope.runId },
      publishQueued: () => assert.fail("an occupied ID cannot publish a new run") });
    const request = retryRequest(f, source);
    const expected = state === "tombstoned" ? refused("tombstoned")
      : { state: "refused", refusal: { reason: "identity-conflict", field: "runId" } };
    withoutEffects(f, request.commandId, () => assert.deepEqual(service.retry(request, descriptor), expected));
  });
});

describe("recover", () => {
  it("rejects a string expected version before requiring a command scope", async () => {
    const f = await world.fixture(), run = create(f);
    const request = { ...retryRequest(f, run), expectedVersion: "1" };
    withoutEffects(f, request.commandId, () => assert.throws(() => f.service.recover(request, descriptor), malformedVersion));
  });

  it.each(["runId", "expectedVersion", "commandId"] as const)("refuses mismatched %s in the scoped product command", async field => {
    const f = await world.fixture(), run = create(f);
    const { request, invoke } = sourceCommand(f, target(run));
    const mismatch = { runId: randomUUID(), expectedVersion: run.version + 1, commandId: randomUUID() };
    const changed = { ...request, [field]: mismatch[field] };
    withoutEffects(f, changed.commandId, () => assert.throws(() => invoke(() => f.service.recover(changed, descriptor)),
      { name: RunContinuationRefusedError.name, message: "run-recovery-command-binding-mismatch" }));
  });

  it("refuses a command ID already used by a different lifecycle operation", async () => {
    const f = await world.fixture(), run = create(f);
    const { request, invoke } = sourceCommand(f, target(run));
    create(f, { commandId: request.commandId, matchKey: "previous-command-owner" });
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, descriptor)), refused("replay-divergent")));
  });

  it("returns an absent source without enqueueing", async () => {
    const f = await world.fixture();
    const { request, invoke } = sourceCommand(f, { runId: randomUUID(), expectedVersion: 1 });
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, descriptor)),
      { state: "absent", runId: request.runId }));
  });

  it("refuses a deleted source", async () => {
    const f = await world.fixture(), run = cancel(f, create(f));
    remove(f, run);
    const { request, invoke } = sourceCommand(f, target(run));
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, descriptor)), refused("source-deleted")));
  });

  it("refuses a stale source version bound to the product command", async () => {
    const f = await world.fixture(), queued = create(f), run = cancel(f, queued);
    const { request, invoke } = sourceCommand(f, target(queued));
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, descriptor)), conflict(run.version)));
  });

  it("refuses recovery while admission is held", async () => {
    const f = await world.fixture(), running = world.runningRun(f.service, f.request, f.runtimeConfig);
    const run = requireLifecycleApplied(f.service.terminalize(world.failureTerminalRequest(running, randomUUID()), descriptor));
    f.database.authority.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: f.runtimeConfig.generation, reason: "shutdown" });
    const { request, invoke } = sourceCommand(f, target(run));
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, descriptor)), refused("policy-refused")));
  });

  it.each(["queued", "cancelled"] as const)("refuses a %s source", async state => {
    const f = await world.fixture(), queued = create(f);
    const run = state === "queued" ? queued : cancel(f, queued);
    const { request, invoke } = sourceCommand(f, target(run));
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, descriptor)), refused("invalid-state")));
  });

  it("refuses descriptor drift against the failed source contract", async () => {
    const f = await world.fixture(), running = world.runningRun(f.service, f.request, f.runtimeConfig);
    const run = requireLifecycleApplied(f.service.terminalize(world.failureTerminalRequest(running, randomUUID()), descriptor));
    const { request, invoke } = sourceCommand(f, target(run));
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, failedSourceReadDescriptor)),
      { state: "refused", refusal: { reason: "schema-mismatch", digest: run.envelope.contractFingerprint } }));
  });

  it("refuses a stale runtime claim token even when its fingerprint matches the source", async () => {
    const f = await world.fixture(), running = world.runningRun(f.service, f.request, f.runtimeConfig);
    const run = requireLifecycleApplied(f.service.terminalize(world.failureTerminalRequest(running, randomUUID()), descriptor));
    const { request, invoke } = sourceCommand(f, target(run));
    const stale = { ...request, runtimeConfig: { ...request.runtimeConfig, generation: request.runtimeConfig.generation + 1 } };
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(stale, descriptor)), refused("runtime-stale")));
  });

  it("refuses an active runtime whose fingerprint differs from the root source", async () => {
    const f = await world.fixture(), running = world.runningRun(f.service, f.request, f.runtimeConfig);
    const run = requireLifecycleApplied(f.service.terminalize(world.failureTerminalRequest(running, randomUUID()), descriptor));
    activateDifferentConfig(f);
    const { request, invoke } = sourceCommand(f, target(run));
    assert.notEqual(request.runtimeConfig.configFingerprint, run.envelope.configFingerprint);
    withoutEffects(f, request.commandId, () => assert.deepEqual(invoke(() => f.service.recover(request, descriptor)), refused("runtime-stale")));
  });

  it("refuses an interrupted delegated source that lacks terminal proof", async () => {
    const f = await delegatedFixture();
    const { workerId } = testWorkerLifetime(f.database, f.root.envelope.workflow, 1);
    const run = requireLifecycleApplied(f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
      workerId, runtimeConfig: selectRunRuntime(f.database.authority) }));
    assert.equal(run.envelope.parent?.runId, f.root.envelope.runId);
    const { run: interrupted } = interrupt(f, run);
    const childDescriptor = f.resolve(run.envelope.workflow);
    assert.ok(childDescriptor);
    const { request, invoke } = sourceCommand(f, target(interrupted));
    withoutEffects(f, request.commandId, () => assert.throws(() => invoke(() => f.execution.lifecycle.recover(request, childDescriptor)),
      { name: RunContinuationRefusedError.name, message: "run-recovery-interrupted-child-terminal-proof-unavailable" }));
  });

  it("replays a native recovery without publishing a second successor", async () => {
    const f = await sourceBoundHarness(failedSourceReadDescriptor, world => sourceBoundReadStores(world, [2]));
    try {
      const queued = f.start(f.proposal());
      assert.equal((await f.execute(queued)).state, "failed");
      const run = f.fresh(queued), { request, invoke } = sourceCommand(f, target(run));
      const recover = () => invoke(() => f.lifecycle.recover(request, f.descriptor, { title: "Recover", actorId: "local-operator" }));
      const next = requireLifecycleApplied(recover());
      assert.equal(next.envelope.retryOf, run.envelope.runId);
      assert.ok(next.envelope.continuation);
      assert.equal(next.lifecycle.state, "queued");
      withoutEffects(f, request.commandId, () => {
        const replay = recover();
        assert.equal(replay.state, "applied-already");
        assert.deepEqual(requireLifecycleApplied(replay), next);
      });
      assert.deepEqual(f.fresh(run), run);
    } finally {
      await f.dispose();
    }
  });
});

describe("delegated recovery", () => {
  it.each(["retry", "recover"] as const)("%s refuses an active runtime with a different fingerprint from the delegated source", async verb => {
    const f = await delegatedFixture();
    const outcomes = [await f.execution.step(f.root, executor.SIGNAL), await f.execution.step(f.root, executor.SIGNAL)];
    assert.deepEqual(outcomes.map(step => step.outcome.state).sort(), ["done", "failed"]);
    const run = f.database.authority.runs.listChildren(f.root.envelope.runId)
      .find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
    assert.ok(run);
    const childDescriptor = f.resolve(run.envelope.workflow);
    assert.ok(childDescriptor);
    activateDifferentConfig(f);
    const { request, invoke } = sourceCommand(f, target(run), verb === "retry" ? "retry" : "recover-run");
    assert.notEqual(request.runtimeConfig.configFingerprint, run.envelope.configFingerprint);
    withoutEffects(f, request.commandId, () =>
      assert.deepEqual(invoke(() => f.execution.lifecycle[verb](request, childDescriptor)), refused("runtime-stale")));
  });
});
