import { closeParkedWriteFixtures, closeParkedWriteProfiles, fixture as parkedFixture, positive } from "./run-record-service.parked-write-fixture.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { createReadModel } from "../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { lifecycleModel } from "../../../support/helpers/backend/lifecycle-model.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createApplicationLifecycle } from "../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { settingsFixture } from "../../../support/helpers/backend/settings-activation-fixture.js";
import { ApplicationAdmissionRefusedError } from "../../../../src/backend/storage/sqlite/run-store-contracts.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { LATEST } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { testAdmittedWorker, testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { workflowProjections } from "../../../../src/workflow-kit/workflow.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("polls current lifecycle facts without collecting the profile closure inventory", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const inventory = vi.spyOn(f.database.custody, "readProfileResourceCustody").mockImplementation(() => {
    throw new Error("lifecycle must not collect the closure inventory");
  });
  const artifacts = vi.spyOn(f.database.custody, "readManagedArtifactReferences").mockImplementation(() => {
    throw new Error("lifecycle must not scan retained JSON for artifacts");
  });
  cleanups.push(() => { inventory.mockRestore(); artifacts.mockRestore(); });
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() {} } });
  cleanups.push(lifecycle.dispose);
  assert.equal((await lifecycle.snapshot()).update, "pending");
  assert.deepEqual((await lifecycle.snapshot()).targets, []);
  const run = f.create();
  assert.equal((await lifecycle.snapshot()).update, "deferred");
  assert.deepEqual((await lifecycle.snapshot()).targets, [{ runId: run.envelope.runId, expectedVersion: run.version, pauseUnavailable: false }]);
  const paused = f.service.pause({ commandId: "a1000000-0000-4000-8000-000000000002", runId: run.envelope.runId, expectedVersion: run.version });
  assert.equal(paused.state, "applied");
  const target = (await lifecycle.snapshot()).targets[0];
  assert.ok(target);
  assert.equal(target.expectedVersion, run.version + 1);
  assert.equal(target.pause?.state, "paused");
  assert.equal(inventory.mock.calls.length, 0);
  assert.equal(artifacts.mock.calls.length, 0);
});

it("refuses changed physical run evidence on the next lifecycle poll", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const run = f.create();
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit() {}, onFailure: error => { throw error; } });
  cleanups.push(lifecycle.dispose);
  assert.equal((await lifecycle.snapshot()).targets[0]?.expectedVersion, run.version);
  const peer = new DatabaseSync(f.path);
  try {
    peer.prepare("UPDATE runs SET version=version+1 WHERE id=?").run(run.envelope.runId);
    assert.throws(() => f.service.read(run.envelope.runId), /version.*whole-record JSON/u);
    await assert.rejects(lifecycle.snapshot(), { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  } finally {
    peer.prepare("UPDATE runs SET version=? WHERE id=?").run(run.version, run.envelope.runId);
    peer.close();
  }
});

it("refuses a queued run whose scalar state claims it is terminal", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const run = f.create();
  const poll = () => createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit() {}, onFailure: error => { throw error; } }).snapshot();
  assert.equal((await poll()).targets[0]?.runId, run.envelope.runId);
  const peer = new DatabaseSync(f.path);
  const move = peer.prepare("UPDATE runs SET state=?, outcome=? WHERE id=?");
  const updateJson = peer.prepare("UPDATE runs SET lifecycle_json=? WHERE id=?");
  const row = peer.prepare("SELECT lifecycle_json FROM runs WHERE id=?").get(run.envelope.runId);
  assert.ok(typeof row?.lifecycle_json === "string");
  try {
    move.run("terminal", "cancelled", run.envelope.runId);
    assert.throws(() => f.service.read(run.envelope.runId), /state.*whole-record JSON/u);
    await assert.rejects(poll(), { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
    updateJson.run(`{"lifecycle":{"state":"terminal"},${row.lifecycle_json.slice(1)}`, run.envelope.runId);
    await assert.rejects(poll(), { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  } finally {
    updateJson.run(row.lifecycle_json, run.envelope.runId);
    move.run("queued", null, run.envelope.runId);
    peer.close();
  }
  assert.equal((await poll()).targets[0]?.runId, run.envelope.runId);
});

it("excludes terminal runs from targets and refuses a corrupt model", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const queued = f.create({ matchKey: "terminal" });
  const terminal = requireLifecycleApplied(f.service.transition({ commandId: randomUUID(), runId: queued.envelope.runId,
    expectedVersion: queued.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: f.clock.now().toISOString() } }));
  const active = f.create({ matchKey: "active" });
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() {} } });
  cleanups.push(lifecycle.dispose);
  const snapshot = await lifecycle.snapshot();
  assert.equal(snapshot.update, "deferred");
  assert.deepEqual(snapshot.targets, [{ runId: active.envelope.runId, expectedVersion: active.version, pauseUnavailable: false }]);
  const peer = new DatabaseSync(f.path);
  const update = peer.prepare("UPDATE runs SET version=? WHERE id=?");
  try {
    update.run(terminal.version + 1, terminal.envelope.runId);
    assert.throws(() => f.service.read(terminal.envelope.runId), /version.*whole-record JSON/u);
    await assert.rejects(lifecycle.snapshot(), { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  } finally {
    update.run(terminal.version, terminal.envelope.runId);
    peer.close();
  }
});

it("holds durable current-runtime admission before awaiting an idle installer and retains it on failure", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  let rejectInstall: ((error: Error) => void) | undefined;
  let installs = 0;
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit: () => { throw new Error("unexpected quit"); },
    onFailure: error => { throw error; }, updateHost: { pending: () => true,
      install: () => { installs += 1; return new Promise<void>((_resolve, reject) => { rejectInstall = reject; }); } } });
  cleanups.push(lifecycle.dispose);
  assert.equal((await lifecycle.snapshot()).update, "pending");
  const installing = lifecycle.installIdleUpdate();
  await vi.waitFor(() => assert.equal(installs, 1));
  assert.equal(f.database.authority.runs.admission().state, "draining");
  assert.throws(() => f.create());
  await assert.rejects(lifecycle.installIdleUpdate(), /application-update-work-active/u);
  assert.ok(rejectInstall); rejectInstall(new Error("fixture installer failed"));
  await assert.rejects(installing, error => error instanceof ApplicationAdmissionRefusedError
    && error.code === "APPLICATION_ADMISSION_REFUSED" && error.cause instanceof Error && error.cause.message === "fixture installer failed");
  assert.equal(f.database.authority.runs.admission().state, "draining");
  const active = f.database.authority.runtimeConfig.get(); assert.ok(active);
  assert.notEqual(f.save({ "timeouts.taskMs": { set: 90_000 } }).state, "applied");
  assert.deepEqual(f.database.authority.runtimeConfig.get(), active);
  assert.equal(f.database.authority.runs.admission().state, "draining");
  f.database.authority.runtimeConfig.activate({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
    configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint, activatedAt: f.clock.now().toISOString() });
  assert.equal(f.database.authority.runs.admission().state, "open");
  assert.equal((await lifecycle.snapshot()).runtimeGeneration, active.generation + 1);
});

it("defers idle updates while a paused run is retained", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const run = f.create();
  const pause = f.service.pause({ commandId: "a1000000-0000-4000-8000-000000000001", runId: run.envelope.runId, expectedVersion: run.version });
  assert.equal(pause.state, "applied");
  let installs = 0;
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() { installs += 1; } } });
  cleanups.push(lifecycle.dispose);
  assert.equal((await lifecycle.snapshot()).update, "deferred");
  const target = (await lifecycle.snapshot()).targets.find(target => target.runId === run.envelope.runId);
  assert.equal(target?.pause?.state, "paused");
  assert.equal(target.pauseUnavailable, false);
  await assert.rejects(lifecycle.installIdleUpdate(), /application-update-work-active/u);
  assert.equal(installs, 0);
  assert.equal(f.database.authority.runs.admission().state, "open");
});

function applicationKernel(f: Pick<Awaited<ReturnType<typeof settingsFixture>>, "database" | "clock" | "service">) {
  const unexpected = (): never => { throw new Error("unexpected kernel effect"); };
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const kernel = createCommandKernel({ lifecycle: f.service, authority: f.database, clock: f.clock, ids: sequentialIdFactory("d"),
    appVersion: "0.1.0", descriptors: { resolve: () => personLookupDescriptor }, applicationQuitAvailable: true,
    configIdentity: { configSnapshotId: runtime.configSnapshotId, configFingerprint: runtime.configFingerprint },
    intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    writeResolution: { recheck: unexpected, resolveAbsent: unexpected }, workerRuntime: { pool: unusedWorkerPool(unexpected) } });
  return { runtime, kernel };
}

it("refuses Pause all when a scalar terminal state conceals a queued run", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const { runtime, kernel } = applicationKernel(f);
  const run = f.create();
  const peer = new DatabaseSync(f.path);
  try {
    peer.prepare("UPDATE runs SET state='terminal', outcome='cancelled' WHERE id=?").run(run.envelope.runId);
    assert.throws(() => kernel.execute({ commandId: "a1000000-0000-4000-8000-000000000003", family: "application", type: "pause-all",
      requestedBy: "local-operator", source: "dashboard", requestedAt: f.clock.now().toISOString(), target: { runtimeGeneration: runtime.generation },
      payload: { targets: [] } }), { message: "restore-run-fence-record-invalid" });
    assert.throws(() => f.service.read(run.envelope.runId), /state.*whole-record JSON/u);
    assert.equal(f.database.authority.runs.admission().state, "open");
  } finally {
    peer.prepare("UPDATE runs SET state='queued', outcome=NULL WHERE id=?").run(run.envelope.runId);
    peer.close();
  }
});

async function pendingQuitWorld(queueError?: Error) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => { vi.useRealTimers(); });
  const f = await settingsFixture(); cleanups.push(f.close);
  const { runtime, kernel } = applicationKernel(f);
  const { member } = testAdmittedWorker(f.database, f.clock, { path: f.path, workflow: "person-lookup", poolIndex: 1, browserSystems: workflowProjections(personLookupDescriptor).systems });
  const stuck = f.create({ matchKey: "settings-proof-stuck" });
  const claim = f.database.authority.runs.claimNext({ workflow: "person-lookup", workerId: member.workerId, now: f.clock.now().toISOString() });
  assert.ok(claim.state === "claimed" && claim.run.envelope.runId === stuck.envelope.runId);
  const waiting = f.create();
  let quits = 0;
  const failures: unknown[] = [];
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit() { quits += 1; }, onFailure: error => { failures.push(error); } });
  cleanups.push(lifecycle.dispose);
  const targets = (await lifecycle.snapshot()).targets.map(({ runId, expectedVersion }) => ({ runId, expectedVersion }));
  const reported: unknown[] = [];
  const commands = createDashboardCommandService({ kernel, quitAccepted: lifecycle.quitAccepted,
    projection: { ingestAuthority() { assert.fail("Pause all and quit refreshes its runs"); }, refreshRun(runId) {
      if (queueError !== undefined && runId === targets[0]?.runId) throw queueError;
    } },
    reportProjectionFailure: error => { reported.push(error); } });
  const request = { commandId: "a1000000-0000-4000-8000-000000000010", family: "application", type: "pause-all-and-quit",
    requestedBy: "local-operator", source: "dashboard", requestedAt: f.clock.now().toISOString(), target: { runtimeGeneration: runtime.generation },
    payload: { confirmed: true, targets } };
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  cleanups.push(() => { prepare.mockRestore(); });
  const quit = await commands.submit(request);
  const usedHistory = prepare.mock.calls.some(([sql]) => sql.includes("canonical_run_page"));
  prepare.mockRestore();
  assert.equal(quit.state, "applied");
  assert.deepEqual(reported, queueError === undefined ? [] : [queueError]);
  assert.equal(f.database.authority.runs.quitAdmission(), request.commandId);
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(quits, 0);
  const acknowledgeStuck = (commandId: string) => f.service.acknowledgePause({ commandId, runId: stuck.envelope.runId,
    claim: { workerId: member.workerId, claimGeneration: claim.run.claimGeneration } }).state;
  return { f, lifecycle, failures, runtime, stuck, waiting, acknowledgeStuck, usedHistory, quits: () => quits,
    replayQuit: () => commands.submit(request), reported };
}

it("observes an accepted quit through a rebuild deadline without another command", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const { runtime, kernel } = applicationKernel(f);
  const host = createReadModel(() => {});
  const requestQuit = vi.fn(), onFailure = vi.fn();
  const lifecycle = createApplicationLifecycle({ database: f.database, model: host.readModel, requestQuit, onFailure });
  const commands = createDashboardCommandService({ kernel, quitAccepted: lifecycle.quitAccepted,
    projection: { ingestAuthority() { assert.fail("unexpected ingest"); }, refreshRun() { assert.fail("unexpected run"); } } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => { vi.useRealTimers(); }, lifecycle.dispose);
  const commandId = randomUUID();
  const result = await commands.submit({ commandId, family: "application", type: "pause-all-and-quit",
    requestedBy: "local-operator", source: "dashboard", requestedAt: f.clock.now().toISOString(),
    target: { runtimeGeneration: runtime.generation }, payload: { confirmed: true, targets: [] } });
  assert.equal(result.state, "applied");
  assert.equal(f.database.authority.runs.quitAdmission(), commandId);
  const seq = f.database.changes.capturedChangeKey().changeLogSeq;
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  cleanups.push(() => { timeout.mockRestore(); });
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(host.readModel.position().state, "rebuilding");
  assert.equal(timeout.mock.calls[0]?.[0], 10_000);
  deadline.abort(new DOMException("Read deadline expired", "TimeoutError"));
  await vi.advanceTimersByTimeAsync(100);
  assert.equal(requestQuit.mock.calls.length, 0);
  assert.equal(onFailure.mock.calls.length, 1);
  const source = lifecycleModel(f.database);
  await source.whenAt(seq, AbortSignal.timeout(5_000));
  const body = source.body("lifecycle");
  assert.ok(body);
  host.publish({ state: "live", seq, acknowledged: 0, removed: [], views: [{ key: "lifecycle", pinned: false, body: body.body }] });
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(requestQuit.mock.calls.length, 1);
  assert.equal(f.database.changes.capturedChangeKey().changeLogSeq, seq);
});

it("refuses to quit when a claimed run has a terminal scalar state", async () => {
  const { f, stuck, quits, failures } = await pendingQuitWorld();
  const claimed = f.database.authority.runs.get(stuck.envelope.runId);
  assert.ok(claimed?.lifecycle.state === "claimed");
  const peer = new DatabaseSync(f.path);
  const move = peer.prepare("UPDATE runs SET state=?, outcome=?, owner_worker_id=?, heartbeat_at=? WHERE id=?");
  try {
    move.run("terminal", "cancelled", null, null, stuck.envelope.runId);
    await vi.advanceTimersByTimeAsync(50);
    assert.equal(failures.length, 1);
    assert.ok(failures[0] instanceof Error && failures[0].name === "DashboardReadModelError");
    assert.throws(() => f.service.read(stuck.envelope.runId), /state.*whole-record JSON/u);
    assert.equal(quits(), 0);
  } finally {
    move.run("claimed", null, claimed.lifecycle.workerId, claimed.lifecycle.heartbeatAt, stuck.envelope.runId);
    peer.close();
  }
});

it("ends a Pause all and quit that cannot complete when the operator resumes a paused run", async () => {
  const { f, lifecycle, waiting, quits } = await pendingQuitWorld();
  assert.equal((await lifecycle.snapshot()).state, "pausing");
  const paused = f.database.authority.runs.get(waiting.envelope.runId); assert.ok(paused);
  assert.equal(paused.pause?.state, "paused");
  const resumed = f.service.resumePaused({ commandId: "a1000000-0000-4000-8000-000000000011", runId: waiting.envelope.runId, expectedVersion: paused.version });
  assert.equal(resumed.state, "applied");
  assert.equal(f.database.authority.runs.admission().state, "open");
  assert.equal((await lifecycle.snapshot()).state, "ready");
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(quits(), 0);
  f.create({ matchKey: "settings-proof-after-quit" });
});

it("quits once the last claimed run of a Pause all and quit reaches its boundary", async () => {
  const { lifecycle, acknowledgeStuck, usedHistory, quits } = await pendingQuitWorld();
  assert.equal(usedHistory, false, "Pause All must not read canonical history pages");
  assert.equal(acknowledgeStuck("a1000000-0000-4000-8000-000000000014"), "applied");
  assert.equal((await lifecycle.snapshot()).state, "pausing");
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(quits(), 1);
});

it("still quits once the claimed run pauses when committed Queue publication fails", async () => {
  const { acknowledgeStuck, quits } = await pendingQuitWorld(new Error("injected Queue refresh failure"));
  assert.equal(acknowledgeStuck("a1000000-0000-4000-8000-000000000014"), "applied");
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(quits(), 1);
});

it("does not quit for a released Pause all and quit when a logout hold takes admission before the next poll", async () => {
  const queueError = new Error("injected Queue refresh failure");
  const { f, lifecycle, runtime, waiting, acknowledgeStuck, quits, replayQuit, reported } = await pendingQuitWorld(queueError);
  const paused = f.database.authority.runs.get(waiting.envelope.runId); assert.ok(paused?.pause?.state === "paused");
  assert.equal(f.service.resumePaused({ commandId: "a1000000-0000-4000-8000-000000000011", runId: waiting.envelope.runId, expectedVersion: paused.version }).state, "applied");

  f.database.authority.runs.holdAdmission({ commandId: "a1000000-0000-4000-8000-000000000012", runtimeGeneration: runtime.generation, reason: "logout" });
  const resumed = f.database.authority.runs.get(waiting.envelope.runId); assert.ok(resumed);
  assert.equal(f.service.pause({ commandId: "a1000000-0000-4000-8000-000000000013", runId: waiting.envelope.runId, expectedVersion: resumed.version }).state, "applied");
  assert.equal(acknowledgeStuck("a1000000-0000-4000-8000-000000000014"), "applied");
  assert.equal((await lifecycle.snapshot()).state, "pausing");
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(quits(), 0);
  assert.equal((await replayQuit()).state, "already-applied");
  assert.equal(f.database.authority.runs.quitAdmission(), undefined);
  assert.deepEqual(reported, [queueError]);
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(quits(), 0);
});

it("serves one application pause from Pause all and quit until every run that can pause has paused", async () => {
  const { lifecycle, acknowledgeStuck } = await pendingQuitWorld();
  assert.equal((await lifecycle.snapshot()).pause, "pause-pending");
  assert.equal(acknowledgeStuck("a1000000-0000-4000-8000-000000000014"), "applied");
  assert.equal((await lifecycle.snapshot()).pause, "paused");
});

it("withdraws every pending pause and ends the quit when the operator resumes all before the pauses are processed", async () => {
  const { f, lifecycle, stuck, waiting, acknowledgeStuck, quits } = await pendingQuitWorld();
  for (const [index, run] of [stuck, waiting].entries()) {
    const current = f.database.authority.runs.get(run.envelope.runId); assert.ok(current);
    assert.equal(f.service.resumePaused({ commandId: `a1000000-0000-4000-8000-00000000002${index}`, runId: run.envelope.runId, expectedVersion: current.version }).state, "applied");
  }
  assert.equal(f.database.authority.runs.admission().state, "open");
  assert.deepEqual([(await lifecycle.snapshot()).state, (await lifecycle.snapshot()).pause], ["ready", "running"]);
  assert.equal(acknowledgeStuck("a1000000-0000-4000-8000-000000000014"), "applied");
  const released = f.database.authority.runs.get(stuck.envelope.runId); assert.ok(released);
  assert.deepEqual([released.lifecycle.state, released.pause], ["queued", undefined]);
  await vi.advanceTimersByTimeAsync(200);
  assert.equal(quits(), 0);
});

it("withholds Pause all and quit while an active run's workflow is missing from this build", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const current = f.create({ matchKey: "current" });
  const retired = f.create({ matchKey: "retired", workflow: "retired-workflow" });
  const lifecycle = (registered: (workflowId: string) => boolean) => {
    const read = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), workflowRegistered: registered, requestQuit() {}, onFailure: error => { throw error; } });
    cleanups.push(read.dispose);
    return read.snapshot();
  };
  const mixed = await lifecycle(workflowId => workflowId === "person-lookup");
  assert.equal(mixed.quitUnavailable, true);
  assert.deepEqual(new Map(mixed.targets.map(target => [target.runId, target.pauseUnavailable])),
    new Map([[current.envelope.runId, false], [retired.envelope.runId, true]]));
  assert.equal((await lifecycle(() => true)).quitUnavailable, undefined);
});

it("applies workflow registration at every poll over cached authority facts", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const run = f.create();
  let registered = true;
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database),
    workflowRegistered: () => registered, requestQuit() {}, onFailure: error => { throw error; } });
  cleanups.push(lifecycle.dispose);
  assert.equal((await lifecycle.snapshot()).targets[0]?.pauseUnavailable, false);
  registered = false;
  const retired = await lifecycle.snapshot();
  assert.deepEqual([retired.targets[0]?.runId, retired.targets[0]?.pauseUnavailable, retired.quitUnavailable], [run.envelope.runId, true, true]);
});

it("refuses an update if work commits between the model read and the admission transaction", async () => {
  const f = await settingsFixture(); cleanups.push(f.close);
  const model = lifecycleModel(f.database);
  const lifecycle = createApplicationLifecycle({ database: f.database, model, requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() { assert.fail("unexpected install"); } } });
  cleanups.push(lifecycle.dispose);
  assert.equal((await lifecycle.snapshot()).update, "pending");
  const body = model.body("lifecycle");
  assert.ok(body);
  const racing = createApplicationLifecycle({ database: f.database, model: { ...model, body() {
    f.create();
    return body;
  } },
    requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() { assert.fail("unexpected install"); } } });
  cleanups.push(racing.dispose);
  await assert.rejects(racing.installIdleUpdate(), /application-update-work-active/u);
  assert.equal(f.database.authority.runs.admission().state, "open");
});

afterAll(closeParkedWriteProfiles);

it("updates quit eligibility at the peer sequence when a parked write returns to the queue", async () => {
  const f = await parkedFixture();
  cleanups.push(closeParkedWriteFixtures);
  const database = AuthorityDatabase.open({ path: f.path, migrationOwner: "lifecycle-peer", busyTimeoutMs: 250 });
  cleanups.push(() => database.close());
  const model = lifecycleModel(database);
  const lifecycle = createApplicationLifecycle({ database, model, workflowRegistered: () => false,
    requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() { assert.fail("unexpected install"); } } });
  cleanups.push(lifecycle.dispose);
  const parked = await lifecycle.snapshot();
  assert.equal(parked.quitUnavailable, undefined);
  assert.equal(parked.update, "deferred");
  await assert.rejects(lifecycle.installIdleUpdate(), /application-update-work-active/u);
  assert.equal(model.body("lifecycle")?.seq, f.db.changes.capturedChangeKey().changeLogSeq);
  positive(f).apply();
  const queued = await lifecycle.snapshot();
  assert.equal(queued.quitUnavailable, true);
  assert.equal(queued.update, "deferred");
  await assert.rejects(lifecycle.installIdleUpdate(), /application-update-work-active/u);
  assert.equal(f.db.authority.runs.admission().state, "open");
  const target = queued.targets[0];
  assert.ok(target);
  assert.equal(target.runId, f.run.envelope.runId);
  assert.equal(model.body("lifecycle")?.seq, f.db.changes.capturedChangeKey().changeLogSeq);
  const service = testRunService(f.db, manualClock(new Date(LATEST)));
  requireLifecycleApplied(service.transition({ commandId: randomUUID(), runId: target.runId, expectedVersion: target.expectedVersion,
    lifecycle: { state: "terminal", outcome: "discarded", endedAt: LATEST } }));
  assert.equal((await lifecycle.snapshot()).update, "pending");
  assert.equal(model.body("lifecycle")?.seq, f.db.changes.capturedChangeKey().changeLogSeq);
});

it("keeps updates deferred after deleting a terminal run with a retained retryable intent", async () => {
  const f = await parkedFixture();
  cleanups.push(closeParkedWriteFixtures);
  const runId = f.run.envelope.runId;
  f.apply();
  releaseSeededWriteOwners(f.db, LATEST);
  const service = testRunService(f.db, manualClock(new Date(LATEST)));
  const run = f.db.authority.runs.get(runId);
  assert.ok(run);
  const terminal = requireLifecycleApplied(service.transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
    lifecycle: { state: "terminal", outcome: "discarded", endedAt: LATEST } }));
  const model = lifecycleModel(f.db);
  const lifecycle = createApplicationLifecycle({ database: f.db, model, requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() { assert.fail("unexpected install"); } } });
  cleanups.push(lifecycle.dispose);
  assert.equal((await lifecycle.snapshot()).update, "deferred");
  assert.equal(service.delete({ commandId: randomUUID(), runId, expectedVersion: terminal.version }).state, "deleted");
  assert.equal(f.db.authority.runs.get(runId), undefined);
  assert.equal(f.db.authority.writeIntents.get(f.parked.writeIntentId)?.status, "retryable");
  const snapshot = await lifecycle.snapshot();
  assert.deepEqual(snapshot.targets, []);
  assert.equal(model.body("lifecycle")?.seq, f.db.changes.capturedChangeKey().changeLogSeq);
  assert.equal(snapshot.update, "deferred");
  await assert.rejects(lifecycle.installIdleUpdate(), /application-update-work-active/u);
  assert.equal(f.db.authority.runs.admission().state, "open");
});

it.each(["parked-write", "paused"] as const)("quits at the peer's committed %s boundary while updates stay deferred", async state => {
  const f = await parkedFixture();
  cleanups.push(closeParkedWriteFixtures);
  const database = AuthorityDatabase.open({ path: f.path, migrationOwner: "quit-peer", busyTimeoutMs: 250 });
  cleanups.push(() => database.close());
  const model = lifecycleModel(database);
  const requestQuit = vi.fn();
  const lifecycle = createApplicationLifecycle({ database, model, requestQuit, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() { assert.fail("unexpected install"); } } });
  cleanups.push(lifecycle.dispose);
  if (state === "paused") positive(f).apply();
  const before = await lifecycle.snapshot();
  const clock = manualClock(new Date(LATEST));
  const { kernel, runtime } = applicationKernel({ database: f.db, clock, service: testRunService(f.db, clock) });
  const targets = before.targets.map(({ runId, expectedVersion }) => ({ runId, expectedVersion }));
  assert.equal(kernel.execute({ commandId: randomUUID(), family: "application", type: "pause-all-and-quit",
    requestedBy: "local-operator", source: "dashboard", requestedAt: LATEST, target: { runtimeGeneration: runtime.generation },
    payload: { confirmed: true, targets } }).state, "applied");
  const seq = f.db.changes.capturedChangeKey().changeLogSeq;
  const after = await lifecycle.snapshot();
  if (state === "paused") assert.equal(after.targets[0]?.pause?.state, "paused");
  assert.equal(after.update, "deferred");
  await assert.rejects(lifecycle.installIdleUpdate(), /application-update-work-active/u);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  cleanups.push(() => { vi.useRealTimers(); });
  lifecycle.quitAccepted();
  await vi.advanceTimersByTimeAsync(50);
  assert.equal(model.body("lifecycle")?.seq, seq);
  assert.equal(requestQuit.mock.calls.length, 1);
});
