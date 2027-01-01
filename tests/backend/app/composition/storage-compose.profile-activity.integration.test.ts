import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { requireLifecycleApplied, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { WorkerMemberView } from "../../../../src/backend/runtime/workers/worker-pool.js";
import type { WorkerStopReason } from "../../../../src/backend/runtime/workers/worker-messages.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { QUEUED_RUN, WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { bindFixtureLogQueue } from "../../../support/helpers/storage/captured-logs.js";
import { childExecutionModules, childExecutionRoot, childExecutionStores } from "../../../support/fixtures/child-execution-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { join } from "node:path";

const AT = "2026-10-21T12:00:00.000Z";
const member = { workflowId: "person-lookup", workerId: "person-lookup-worker-1", ordinal: 1, poolIndex: 1 };
const live: WorkerMemberView = { member, lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", version: 0, state: "running", directive: "run", pid: 4242,
  startedAt: AT, activity: { state: "idle" }, browsers: [], exit: undefined, held: undefined };
const delegatedWorld = createDelegationExecutionWorld({ root: childExecutionRoot, modules: childExecutionModules });

function heldPool(views: WorkerMemberView[], end: Partial<WorkerMemberView> = {}) {
  const stops: WorkerStopReason[] = [];
  let release = () => {};
  const released = new Promise<void>(resolve => { release = resolve; });
  let current = views;
  return { stops, release, pool: {
    snapshot: () => current,
    async stopAll(reason: WorkerStopReason) {
      stops.push(reason);
      await released;
      current = current.map(view => ({ ...view, state: "exited", exit: { code: 0, signal: null, at: AT, outcome: "stopped", settlement: "settled" }, ...end }));
      return current;
    },
  } };
}

async function fixture() {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date(AT));
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission, credentials: boundProfileCredentials(f.admission), clock, hostFacts: { primaryDisplay: null } });
  bindFixtureLogQueue(context.database);
  const lifecycle = new RunRecordService({ database: context.database, clock, ids: { uuid: randomUUID },
    resolveDescriptor: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined, publishQueued: () => { throw new Error("activity proof cannot enqueue"); } });
  const input = { admission: f.admission, database: context.database, clock, lifecycle };
  return { ...f, context, input, profileId: f.admission.profileBinding.profileId,
    async cleanup() { await context.account.close(); context.database.close(); await f.close(); } };
}

it("is quiescent with no owners, refuses another person, and drains a logout through the pool", async () => {
  const f = await fixture(), pool = heldPool([]);
  try {
    const activity = composeProfileActivity({ ...f.input, supervisor: pool.pool });
    assert.equal(activity.hasUnquiescedWork(f.profileId), false);
    assert.throws(() => activity.hasUnquiescedWork(randomUUID()), /owner-mismatch/u);
    activity.requestCancellation(f.profileId);
    assert.equal(activity.hasUnquiescedWork(f.profileId), true);
    assert.deepEqual(pool.stops, ["logout"]);
    pool.release();
    await activity.awaitCancellation();
    assert.equal(activity.hasUnquiescedWork(f.profileId), false);
  } finally { pool.release(); await f.cleanup(); }
});

it("a live member keeps the person busy until its exit is observed", async () => {
  const f = await fixture(), pool = heldPool([live]);
  try {
    const activity = composeProfileActivity({ ...f.input, supervisor: pool.pool });
    assert.equal(activity.hasUnquiescedWork(f.profileId), true);
    activity.requestCancellation(f.profileId);
    pool.release();
    await activity.awaitCancellation();
    assert.equal(activity.hasUnquiescedWork(f.profileId), false);
  } finally { pool.release(); await f.cleanup(); }
});

function enqueueQueuedRun(f: Awaited<ReturnType<typeof fixture>>) {
  const runtime = f.context.database.authority.runtimeConfig.get(); assert.ok(runtime);
  f.context.database.authority.runs.enqueue(RunRecordSchema.parse({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope,
    configSnapshotId: runtime.configSnapshotId, configFingerprint: runtime.configFingerprint } }));
  return runtime;
}

async function drainLogout(f: Awaited<ReturnType<typeof fixture>>) {
  const pool = heldPool([]); pool.release();
  const activity = composeProfileActivity({ ...f.input, supervisor: pool.pool });
  activity.requestCancellation(f.profileId); await activity.awaitCancellation();
  assert.equal(activity.hasUnquiescedWork(f.profileId), false);
  const run = f.context.database.authority.runs.get(QUEUED_RUN.envelope.runId); assert.ok(run);
  return run;
}

it.each(["shutdown", "sign-out"] as const)("records %s when pausing a queued run", async origin => {
  const f = await fixture();
  try {
    enqueueQueuedRun(f);
    const pool = heldPool([]); pool.release();
    const activity = composeProfileActivity({ ...f.input, supervisor: pool.pool });
    if (origin === "shutdown") activity.requestShutdown(f.profileId);
    else activity.requestCancellation(f.profileId);
    await activity.awaitCancellation();
    assert.equal(activity.hasUnquiescedWork(f.profileId), false);
    const run = f.context.database.authority.runs.get(QUEUED_RUN.envelope.runId); assert.ok(run);
    assert.equal(run.lifecycle.state, "queued"); assert.equal(run.pause?.state, "paused");
    assert.equal(run.pause?.origin, origin);
  } finally { await f.cleanup(); }
});

it("leaves an already paused run as it was on logout", async () => {
  const f = await fixture();
  try {
    enqueueQueuedRun(f);
    const paused = requireLifecycleApplied(f.input.lifecycle.pause({ commandId: randomUUID(), runId: QUEUED_RUN.envelope.runId, expectedVersion: QUEUED_RUN.version }));
    assert.deepEqual(await drainLogout(f), paused);
  } finally { await f.cleanup(); }
});

it("records that the logout drain, not the operator, cancelled a claimed run", async () => {
  const f = await fixture(), pool = heldPool([]);
  try {
    const runtime = enqueueQueuedRun(f);
    const { workerId } = testAdmittedWorker(f.context.database, f.input.clock,
      { path: join(f.admission.stateRoot, "state.db"), workflow: WORKFLOW_ID, poolIndex: 1, browserSystems: [] });
    const claimed = requireLifecycleApplied(f.input.lifecycle.claimNext({ commandId: randomUUID(), workflow: WORKFLOW_ID, workerId,
      runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } }));
    pool.release();
    const activity = composeProfileActivity({ ...f.input, supervisor: pool.pool });
    activity.requestCancellation(f.profileId); await activity.awaitCancellation();
    const requested = f.context.database.authority.runs.get(QUEUED_RUN.envelope.runId); assert.ok(requested);
    assert.deepEqual([requested.lifecycle.state, requested.cancelRequested], ["claimed", true]);
    const settled = requireLifecycleApplied(f.input.lifecycle.terminalize({ kind: "cancelled", commandId: randomUUID(), runId: QUEUED_RUN.envelope.runId,
      expectedVersion: requested.version, claim: { workerId, claimGeneration: claimed.claimGeneration }, endedAt: f.input.clock.now().toISOString() }, personLookupDescriptor));
    assert.ok(settled.lifecycle.state === "terminal");
    assert.deepEqual([settled.lifecycle.outcome, settled.lifecycle.errorSummary], ["cancelled", `RUN_LOGOUT_CANCELLED: ${ERROR_CATALOG.RUN_LOGOUT_CANCELLED.text}`]);
  } finally { pool.release(); await f.cleanup(); }
});

it("holds shutdown admission before stopping workers and rejects a late enqueue", async () => {
  const f = await fixture(), pool = heldPool([live]);
  try {
    const activity = composeProfileActivity({ ...f.input, supervisor: pool.pool });
    assert.equal(f.context.database.authority.runs.admission().state, "open");
    activity.requestShutdown(f.profileId);
    assert.equal(f.context.database.authority.runs.admission().state, "draining");
    assert.throws(() => f.context.database.authority.runs.enqueue(QUEUED_RUN), /application-admission-draining/u);
    assert.equal(activity.hasUnquiescedWork(f.profileId), true);
    await new Promise(resolve => { setImmediate(resolve); });
    assert.deepEqual(pool.stops, ["shutdown"]);
    pool.release();
    await activity.awaitCancellation();
    assert.equal(activity.hasUnquiescedWork(f.profileId), false);
    assert.equal(f.context.database.authority.runs.admission().state, "draining");
  } finally { pool.release(); await f.cleanup(); }
});

it("refuses shutdown when another connection settles a paused run between the custody reads", async () => {
  const f = await fixture();
  const peer = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "shutdown-custody-peer" },
    { clock: f.input.clock, credentials: f.context.credentials });
  try {
    enqueueQueuedRun(f);
    const activity = composeProfileActivity({ ...f.input, supervisor: { stopAll: async () => [], snapshot() {
      const run = peer.authority.runs.get(QUEUED_RUN.envelope.runId);
      assert.equal(run?.pause?.state, "paused");
      assert.ok(run);
      const settled = peer.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: run.version, now: AT,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: AT } });
      assert.equal(settled.state, "applied");
      return [];
    } } });
    activity.requestShutdown(f.profileId);
    await activity.awaitCancellation();
    assert.throws(() => activity.hasUnquiescedWork(f.profileId), /profile-resource-custody-changed/u);
  } finally { peer.close(); await f.cleanup(); }
});

it("fails shutdown when a member's exit was never observed", async () => {
  const f = await fixture(), pool = heldPool([live], { held: "exit-unobserved", exit: undefined });
  try {
    const activity = composeProfileActivity({ ...f.input, supervisor: pool.pool });
    activity.requestShutdown(f.profileId);
    pool.release();
    await assert.rejects(activity.awaitCancellation(), (error: unknown) => error instanceof AggregateError
      && error.errors.some(cause => cause instanceof Error && "code" in cause && cause.code === "WORKER_EXIT_UNOBSERVED"));
    assert.throws(() => activity.hasUnquiescedWork(f.profileId), AggregateError);
  } finally { pool.release(); await f.cleanup(); }
});

for (const failure of ["none", "command"] as const) it(`shutdown awaits command custody beside the pool with ${failure} failure`, async () => {
  const f = await fixture(), pool = heldPool([]);
  let finishCommand = () => {}, rejectCommand = (_error: Error) => {};
  const commandCompletion = new Promise<void>((resolve, reject) => { finishCommand = resolve; rejectCommand = reject; });
  const commandFailure = new Error("fixture shutdown command failure");
  let commandBusy = true, commandCancelled = false;
  try {
    const command = {
      hasUnquiescedWork(id: string) { assert.equal(id, f.profileId); return commandBusy; },
      requestCancellation(id: string) { assert.equal(id, f.profileId); commandCancelled = true; },
      awaitCancellation: () => commandCompletion,
    };
    const activity = composeProfileActivity({ ...f.input, commandActivities: new Set([command]), supervisor: pool.pool });
    activity.requestShutdown(f.profileId);
    assert.equal(commandCancelled, true);
    pool.release();
    assert.equal(activity.hasUnquiescedWork(f.profileId), true);
    commandBusy = false;
    if (failure === "command") rejectCommand(commandFailure); else finishCommand();
    if (failure === "none") {
      await activity.awaitCancellation(); assert.equal(activity.hasUnquiescedWork(f.profileId), false);
    } else {
      await assert.rejects(activity.awaitCancellation(), (error: unknown) => error instanceof AggregateError && error.errors.includes(commandFailure));
    }
  } finally { pool.release(); finishCommand(); await f.cleanup(); }
});

it.each(["shutdown", "logout"] as const)("%s pause IDs let one batch Resume make its child claimable", async stop => {
  const batch = await delegatedWorld.fixture(childExecutionStores);
  const { execution, run, database } = batch;
  const delegated = await execution.step(run, delegatedWorld.SIGNAL);
  assert.equal(delegated.outcome.state, "yielded-delegation");
  const child = database.authority.runs.listChildren(run.envelope.runId)[0]; assert.ok(child);
  const pool = heldPool([]); pool.release();
  const profile = batch.profile;
  const activity = composeProfileActivity({ admission: profile.admission, database, clock: batch.clock,
    lifecycle: execution.lifecycle, supervisor: pool.pool });
  try {
    if (stop === "shutdown") activity.requestShutdown(profile.admission.profileBinding.profileId);
    else activity.requestCancellation(profile.admission.profileBinding.profileId);
    await activity.awaitCancellation();
    const pausedRoot = database.authority.runs.get(run.envelope.runId);
    const pausedChild = database.authority.runs.get(child.envelope.runId);
    assert.ok(pausedRoot && pausedChild);
    assert.equal(pausedRoot?.pause?.state, "paused");
    assert.equal(pausedChild?.pause?.state, "paused");
    if (stop === "shutdown") {
      const active = database.authority.runtimeConfig.get(); assert.ok(active);
      database.authority.runtimeConfig.activate({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
        configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint, activatedAt: batch.clock.now().toISOString() });
    }
    const resumed = execution.kernel.execute({ commandId: randomUUID(), requestedAt: batch.clock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "run", type: "resume",
      target: { runId: run.envelope.runId, expectedVersion: pausedRoot.version } });
    assert.equal(resumed.state, "applied", JSON.stringify(resumed));
    assert.equal(database.authority.runs.get(run.envelope.runId)?.pause, undefined);
    assert.equal(database.authority.runs.get(child.envelope.runId)?.pause, undefined);
    const runtime = database.authority.runtimeConfig.get(); assert.ok(runtime);
    const claim = execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: run.envelope.workflow,
      workerId: delegated.claim.workerId, runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
        settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
    assert.ok(claim.state === "applied" || claim.state === "applied-already", JSON.stringify(claim));
    assert.ok("run" in claim);
    assert.equal(claim.run.envelope.runId, child.envelope.runId);
  } finally { await delegatedWorld.cleanup(); }
});
