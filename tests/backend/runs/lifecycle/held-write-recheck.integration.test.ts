import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createOperatorQueueProjection } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/worker-process.js";
import { launchRefusal } from "../../../../src/backend/runs/start/launch-modes.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { requireStoppedPool } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { IsoInstantSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { PreflightAdmissionRefusal, PreflightAdmissionScopeSchema } from "../../../../src/rules/preflight/preflight-admission.js";
import { afterEach, it, vi } from "vitest";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { coldPreflightRecheckPort, lifecycleCommandId, resumeSystemPausedRuns, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { testRunContinuation, testRunService, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../../support/fixtures/write-sequencer-contracts.js";
import { unverifiedWriteDescriptor, writeFixtureDescriptor, writeFixtureQueuedRun, writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { checkResumeSources, historicalRelease, operatorEdit, withdrawWorkerPause } from "../../../support/helpers/backend/held-check-interrupts.js";
import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);
const origins = ["original", "read-back", "probe", "lost claim", "crash"] as const;
type PauseOrigin = "shutdown" | "operator" | "sign-out";
async function shutdown(harness: Awaited<ReturnType<typeof roundTrip>>, database: AuthorityDatabase, boundary?: Boundary, origin: PauseOrigin = "shutdown") {
  const { profile, clock } = harness;
  const activity = composeProfileActivity({ admission: profile.admission, database, clock, lifecycle: testRunService(database, clock),
    supervisor: { snapshot: () => [], stopAll: async () => [] } });
  const request = () => activity.requestShutdown(profile.admission.profileBinding.profileId);
  if (boundary === undefined && origin === "sign-out") activity.requestCancellation(profile.admission.profileBinding.profileId);
  else if (boundary === undefined) request();
  else if (boundary === "raced" || boundary === "released" || boundary === "overlap") {
    historicalRelease(harness, boundary);
    request();
  } else {
    const report = await harness.resume(undefined, async () => {
      const run = database.authority.runs.get(runId);
      const phase = boundary === "withdraw" ? "validating" : boundary === "validating" ? boundary : "running";
      if (run?.lifecycle.state !== phase || run.pause) return;
      if (boundary === "worker") await withdrawWorkerPause(harness);
      if (boundary === "running withdrawal") {
        const pending = operatorEdit(harness, "pause");
        const again = testRunService(database, clock).pause({ commandId: randomUUID(), runId, expectedVersion: pending.version, origin: "shutdown" });
        assert.equal(again.state, "applied");
        assert.deepEqual(database.authority.runs.get(runId), pending);
        operatorEdit(harness, "resume");
      }
      if (boundary === "withdraw") {
        operatorEdit(harness, "pause");
        operatorEdit(harness, "resume");
        operatorEdit(harness, "pause");
        operatorEdit(harness, "resume");
      }
      if (boundary === "all" || boundary === "quit") {
        const runtime = database.authority.runtimeConfig.get();
        assert.ok(runtime);
        const result = harness.kernel.execute({ family: "application", type: boundary === "quit" ? "pause-all-and-quit" : "pause-all", commandId: randomUUID(),
          requestedBy: "local-operator", requestedAt: clock.now().toISOString(), source: "dashboard",
          target: { runtimeGeneration: runtime.generation }, payload: { targets: [{ runId, expectedVersion: run.version }], ...(boundary === "quit" ? { confirmed: true } : {}) } });
        assert.equal(result.state, "applied");
        return;
      }
      if (origin === "shutdown") return request();
      if (origin === "operator") operatorEdit(harness, "pause");
      else assert.equal(testRunService(database, clock).pause({ runId, expectedVersion: run.version, commandId: randomUUID(), origin }).state, "applied");
    });
    assert.deepEqual(report.outcomes[0], { state: "abandoned", runId, reason: "paused" });
    assert.deepEqual(database.authority.runs.get(runId)?.lifecycle, { state: "queued", requeuedFrom: "recovery" });
  }
  if (boundary === "quit" || origin !== "shutdown" && boundary !== undefined) request();
  await activity.awaitCancellation();
  assert.equal(database.authority.runs.admission().state, origin === "sign-out" && !boundary ? "open" : "draining");
  const reopened = harness.restart().database;
  const active = reopened.authority.runtimeConfig.get();
  assert.ok(active);
  const { settingsRevision, settingsFingerprint, configSnapshotId, configFingerprint } = active;
  reopened.authority.runtimeConfig.activate({ settingsRevision, settingsFingerprint, configSnapshotId, configFingerprint, activatedAt: clock.now().toISOString() });
  resumeSystemPausedRuns(reopened, testRunService(reopened, clock));
  return reopened;
}
type Boundary = "quit" | "worker" | "running withdrawal" | "all" | "validating" | "running" | "withdraw" | "released" | "raced" | "overlap";
async function queueCheck(origin: typeof origins[number]) {
  const descriptor = origin === "read-back" ? writeFixtureSaveDescriptor : writeFixtureDescriptor;
  const harness = await roundTrip(descriptor, undefined, descriptor);
  const { database, clock, world, kernel, profile } = harness;
  if (origin === "read-back") world.verifyResults.push({ state: "unknown", reason: "Read unavailable", observedAt: clock.now().toISOString() });
  await harness.park(origin !== "read-back");
  const intent = parkedIntent(database);
  assert.ok(intent.status === "parked");
  const check = (expectedVersion: number) => resolutionCommand("recheck-write", {
    runId, expectedVersion, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
  }, {});
  const first = database.authority.runs.get(runId);
  assert.ok(first?.lifecycle.state === "parked-write");
  world.events.length = 0;
  const lostClaimId = randomUUID();
  const repark = ["probe", "crash", "lost claim"].includes(origin);
  if (repark) {
    assert.equal(kernel.execute(check(first.version)).state, "applied");
    clock.advanceWall(1_000);
    if (origin === "probe") {
      world.probeResults.push({ state: "unknown", reason: "Still unknown", observedAt: clock.now().toISOString() });
      assert.equal((await harness.resume()).outcomes[0]?.state, "parked-write");
    } else {
      const service = testRunService(database, clock, descriptor);
      const { workerId } = testWorkerLifetime(database, descriptor.id, 1);
      const claimed = service.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId, runtimeConfig: selectRunRuntime(database.authority) });
      assert.ok(claimed.state === "applied");
      const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
      const request = { commandId: lostClaimId, runId, expectedVersion: claimed.run.version, claim };
      if (origin === "crash") {
        const lock = profile.admission.lifetime;
        assert.ok(lock instanceof RuntimeLifetimeLock);
        assert.equal(service.recoverCrash({ ...request, now: clock.now().toISOString() }, lock).state, "applied");
      } else assert.equal(service.requeue({ ...request, cause: "recovery" }).state, "recovery-required");
    }
  }
  const latest = database.authority.runs.get(runId);
  assert.ok(latest?.lifecycle.state === "parked-write");
  if (repark) assert.notDeepEqual(latest.lifecycle, first.lifecycle);
  const prior = check(latest.version);
  assert.equal(kernel.execute(prior).state, "applied");
  const queued = database.authority.runs.get(runId);
  assert.ok(queued);
  return { harness, descriptor, check, prior, latest, intent, lostClaimId, queued };
}
async function reopenPausedCheck(origin: typeof origins[number], twice: boolean, boundary?: Boundary, { live = false, source = "shutdown" }: { live?: boolean; source?: PauseOrigin } = {}) {
  const { harness, descriptor, check, prior, latest, intent, lostClaimId, queued } = await queueCheck(origin);
  const { database, clock, world, profile } = harness;
  const before = parkedIntent(database), attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const firstOpen = await shutdown(harness, database, boundary, source);
  const pause = firstOpen.authority.runs.get(runId);
  assert.ok(pause?.pause?.origin === source);
  const pending = parkedIntent(firstOpen);
  assert.deepEqual(pending, before);
  assert.deepEqual(firstOpen.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.equal(pause.claimGeneration, latest.claimGeneration + Number(boundary !== undefined));
  const reopened = twice ? await shutdown(harness, firstOpen) : firstOpen;
  assert.deepEqual(reopened.authority.runs.get(runId), pause);
  assert.deepEqual(parkedIntent(reopened), pending);
  const { configSnapshotId, configFingerprint } = latest.envelope;
  const held = unverifiedWriteDescriptor();
  assert.ok(launchRefusal(held, false, { inputs: [latest.input.parsed.value] }));
  const lifecycle = testRunService(reopened, clock, live ? descriptor : held);
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const projection = createOperatorQueueProjection({ database: reopened, clock, reader: lifecycle, stateRoot: profile.stateRoot, appVersion: "0.1.0",
    descriptorSetHash: latest.envelope.contractFingerprint, ledger: createTransactionHistory(reopened.authority), descriptors });
  const row = reopened.withAuthorityReadSnapshot(() => projection.queueSurface(runId));
  assert.equal(row?.pauseControl?.command, "resume");
  assert.equal(row?.actions.some(action => ["pause", "rename", "bump"].includes(action.key)), false);
  const proof = assertPauseProof(reopened, lifecycle, { queued, pause, boundary });
  if (twice && boundary === undefined) rejectCompetingPauses(reopened, pause.version);
  const ids = { uuid: randomUUID };
  const operator = createCommandKernel({ authority: reopened, clock, ids, lifecycle, descriptors, appVersion: "0.1.0",
    configIdentity: { configSnapshotId, configFingerprint }, workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ ids, descriptors, continuation: testRunContinuation(reopened, clock) }) });
  const { workerId } = testWorkerLifetime(reopened, descriptor.id, 1);
  const claim = () => lifecycle.claimNext({ commandId: randomUUID(), workflow: held.id, workerId,
    runtimeConfig: selectRunRuntime(reopened.authority) }, () => assert.fail("held work cannot reach execution"));
  const independent = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const sibling = RunRecordSchema.parse({ ...independent, envelope: { ...independent.envelope, configSnapshotId, configFingerprint } });
  assert.equal(reopened.authority.runs.enqueue(sibling).state, "inserted");
  const scope = PreflightAdmissionScopeSchema.parse({ configSnapshotId, configFingerprint,
    descriptorFingerprint: held.contractFingerprint, requestedCapabilities: ["executor.run"] });
  const refusal = new PreflightAdmissionRefusal("blocked", "Fixture cold Preflight refused.");
  const workers = composeWorkerPool({
    admission: profile.admission, sessionGeneration: profile.machine.readProfileRegistry().sessionGeneration,
    profileRoot: join(profile.stateRoot, "browsers"), database: reopened, clock, scheduler: harness.scheduler, maxWorkers: 1, ids, lifecycle,
    launch: { command: process.execPath, cwd: profile.workspace, prefixArgs: [], environment: {} },
    spawn: () => assert.fail("Preflight refused"), settleExit: () => assert.fail("no worker started"), onFault: error => assert.fail(error),
    preflight: { currentScope: () => scope, admission: { prepare: async () => { throw refusal; }, assertReady: () => assert.fail("Preflight refused") } },
  });
  const cold = (restored = true) => assert.rejects(workers.ensureRunning(held.id), error => error instanceof Error
    && (restored ? error.cause instanceof Error && error.cause.cause === refusal : error.cause === refusal));
  return { reopened, operator, clock, world, check, prior, latest, intent, claim, cold, sibling, workers, lostClaimId, proof };
}
type Fact = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];
const claimFaults = ["missing fact", "wrong worker", "stale claim", "duplicate fact"];
function corruptClaim(facts: Fact[], fault: string, generation?: number): Fact[] {
  const latest = facts.filter(row => row.fact.kind === "claimed").at(generation === undefined ? -1 : generation - 1);
  assert.ok(latest?.fact.kind === "claimed");
  if (fault === "missing probe finish") return facts.slice(0, -1);
  if (fault === "missing fact") return facts.filter(row => row !== latest);
  if (fault === "duplicate fact") return [...facts, latest];
  if (fault === "wrong worker") {
    const workerId = WorkerIdSchema.parse("different-worker");
    return facts.map(row => row === latest ? { ...row, fact: { ...latest.fact, workerId } } : row);
  }
  if (fault === "stale claim") {
    const at = IsoInstantSchema.parse("2000-01-01T00:00:00.000Z");
    return facts.map(row => row === latest ? { ...row, fact: { ...latest.fact, at } } : row);
  }
  return facts;
}
function assertPauseProof(reopened: AuthorityDatabase, lifecycle: ReturnType<typeof testRunService>,
  { queued, pause, boundary }: { queued: RunRecord; pause: RunRecord; boundary: Boundary | undefined }) {
  assert.ok(pause.pause);
  const journal = reopened.authority.lifecycleJournal;
  const proof = new Map<string, string>();
  if (boundary !== undefined) {
    for (let version = queued.version + 1; version <= pause.version; version++) {
      const command = journal.findRunRevision(runId, version);
      assert.ok(command);
      proof.set(String(version), command.commandId);
    }
    assert.equal(journal.findRunRevision(runId, queued.version + 1)?.operation, "claim-next");
    const validation = queued.version + 2 + Number(boundary === "raced");
    const ack = pause.version - Number(boundary === "released");
    const pauseVersion = boundary === "raced" ? validation - 1 : boundary === "overlap" ? ack - 3 : boundary === "released" ? pause.version : ack - 1;
    assert.equal(journal.findRunRevision(runId, validation)?.operation, "worker-transition");
    assert.equal(journal.findRunRevision(runId, pauseVersion)?.commandId, pause.pause.commandId);
    assert.equal(journal.findRunRevision(runId, ack)?.operation, "acknowledge-pause");
    assert.equal(journal.findRunRevision(runId, ack)?.commandId, lifecycleCommandId("executor-pause", {
      runId, generation: pause.claimGeneration, ...(boundary === "released" ? {} : { commandId: pause.pause.commandId }),
    }));
    assert.equal(reopened.authority.runStateFacts.list(runId).filter(row => row.fact.kind === "claimed").length, pause.claimGeneration);
  } else assert.equal(journal.findRunRevision(runId, pause.version)?.commandId, pause.pause.commandId);
  for (let version = 2; version < queued.version; version++) {
    const command = journal.findRunRevision(runId, version);
    if (command?.operation === "claim-next") proof.set(String(version), command.commandId);
  }
  assert.equal([...proof.values()].filter(id => {
    const command = journal.getCommand(id);
    return command && "operation" in command && command.operation === "claim-next";
  }).length, pause.claimGeneration);
  const pending = parkedIntent(reopened);
  const withdrawals = boundary === "withdraw" || boundary === "released" || boundary === "worker" || boundary === "running withdrawal";
  const extra = withdrawals ? ["missing Resume", "ambiguous Resume", "missing outcome", "stale outcome", "wrong outcome"] : [];
  if (withdrawals || boundary === "quit" || pause.pause.origin === "operator") extra.push("missing Pause audit", "stale Pause audit");
  const wrongId = lifecycleCommandId("operator-pause", pause.pause.commandId);
  const wrongOrigin = pause.pause.origin === "operator" ? "shutdown" : "operator";
  for (const hidden of [...proof.values(), ...extra, ...claimFaults, ...claimFaults.map(key => "park " + key), "first worker", "wrong origin", "duplicate generation"]) {
    const transaction = reopened.withAuthorityTransaction.bind(reopened);
    const intercept = vi.spyOn(reopened, "withAuthorityTransaction").mockImplementation(
      <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
        ...repositories,
        commands: { ...repositories.commands, listRunPauses: (id, version, applied) => boundary === "quit" && hidden === "missing Pause audit" && applied !== false
          ? [] : repositories.commands.listRunPauses(id, version, applied), listRunResumes: (id, version, appliedOnly) => {
          const sources = repositories.commands.listRunResumes(id, version, appliedOnly);
          if (hidden === "missing Resume") return [];
          return hidden === "ambiguous Resume" ? [...sources, ...sources] : sources;
        } },
        commandAudits: { ...repositories.commandAudits, findByCommand: id => {
          const audit = repositories.commandAudits.findByCommand(id);
          if (audit?.request.type === "pause" || audit?.request.type === "pause-all" || audit?.request.type === "pause-all-and-quit" || audit?.request.type === "pause-worker") {
            if (hidden === "missing Pause audit") return undefined;
            if (hidden === "stale Pause audit") return { ...audit, versionChanges: [] };
          }
          if (audit?.request.family !== "run" || audit.request.type !== "resume") return audit;
          if (hidden === "missing outcome") return undefined;
          if (hidden === "stale outcome") return { ...audit, versionChanges: [] };
          if (hidden === "wrong outcome") return { ...audit, result: { ...audit.result, commandId: wrongId } };
          return audit;
        } },
        runStateFacts: { ...repositories.runStateFacts,
          list: id => hidden === "first worker" ? corruptClaim(repositories.runStateFacts.list(id), "wrong worker", 1)
            : hidden.startsWith("park ") ? corruptClaim(repositories.runStateFacts.list(id), hidden.slice(5), queued.claimGeneration)
            : corruptClaim(repositories.runStateFacts.list(id), hidden) },
        lifecycleJournal: { ...repositories.lifecycleJournal,
          claimVersions: id => {
            const versions = repositories.lifecycleJournal.claimVersions(id);
            return hidden === "duplicate generation" ? [...versions, ...versions] : versions;
          },
          findRunPause: (id, version) => {
            const audit = repositories.lifecycleJournal.findRunPause(id, version);
            if (hidden !== "wrong origin" || !audit) return audit;
            const request = { commandId: audit.request.commandId, runId, expectedVersion: version - 1, origin: wrongOrigin };
            return { ...audit, request: { ...audit.request, request, requestFingerprint: runLifecycleRequestFingerprint("pause", request) } };
          },
          findAuditByCommand: id => id === hidden ? undefined : repositories.lifecycleJournal.findAuditByCommand(id) },
      })));
    try {
      assert.deepEqual(lifecycle.resumePaused({ commandId: randomUUID(), runId, expectedVersion: pause.version }),
        { state: "refused", refusal: { reason: "policy-refused" } });
      assert.deepEqual(reopened.authority.runs.get(runId), pause);
      assert.deepEqual(parkedIntent(reopened), pending);
    } finally { intercept.mockRestore(); }
  }
  return proof;
}
function rejectCompetingPauses(database: AuthorityDatabase, version: number) {
  const owner = database.authority.lifecycleJournal.findRunPause(runId, version);
  assert.ok(owner?.result.kind === "run");
  const rollback = new Error("roll back synthetic journal conflict");
  for (const [expectedVersion, appliedVersion] of [[version - 1, version], [version, version], [version - 2, version], [version - 1, version - 1]] as const) {
    assert.throws(() => database.withAuthorityTransaction(({ lifecycleJournal }) => {
      const commandId = randomUUID();
      const request = { commandId, runId, expectedVersion, origin: "shutdown" };
      const command = { ...owner.request, commandId, request, fence: { kind: "version", expectedVersion },
        requestFingerprint: runLifecycleRequestFingerprint("pause", request) };
      lifecycleJournal.insertCommand(command);
      const result = expectedVersion === version
        ? { ...owner.result, terminal: { outcome: "cancelled", endedAt: owner.completedAt } } : { ...owner.result, appliedVersion };
      lifecycleJournal.insertAudit({ ...owner, request: command, result, auditId: commandId });
      assert.equal(lifecycleJournal.findRunRevision(runId, appliedVersion), undefined);
      throw rollback;
    }), error => error === rollback);
  }
}
it.each(["withdraw", "released", "raced", "overlap", "all", "quit", "worker", "running withdrawal"] as const)("recovers an interrupted Check across %s revisions with an exact executor release", async boundary => {
  const source = boundary === "all" || boundary === "raced" || boundary === "overlap" ? "operator" : "shutdown";
  await exerciseCheck("original", true, boundary, source);
});
it.each(["withdraw", "released", "raced", "overlap", "all", "quit", "worker", "running withdrawal"] as const)("allows manual Resume and cold restoration without a hold after %s", async boundary => {
  const source = boundary === "all" || boundary === "raced" || boundary === "overlap" ? "operator" : "shutdown";
  await resumeWithoutHold(source, boundary);
});
it.each(["preclaim", "stale release", "contradictory Pause", "missing Pause command", "complete"] as const)("restores an unpaused Check only with exact evidence after %s", async fault => {
  const { harness, latest, intent, prior } = await queueCheck("original");
  const { database, clock, world } = harness;
  const attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const pending = parkedIntent(database);
  const audit = database.authority.commandAudits.findByCommand(prior.commandId);
  const released = historicalRelease(harness, "released", fault === "preclaim" || fault === "stale release" ? fault : undefined);
  const reopened = harness.restart().database;
  const service = testRunService(reopened, clock, unverifiedWriteDescriptor());
  const { runs, lifecycleJournal, commandAudits, writeAttempts } = reopened.authority;
  if (fault === "contradictory Pause") reopened.withAuthorityTransaction(() => {
    const version = released.version - 1;
    const withdrawal = lifecycleJournal.findRunPause(runId, version);
    assert.ok(withdrawal?.result.kind === "run" && withdrawal.result.appliedVersion === version);
    const commandId = randomUUID();
    const request = { commandId, runId, expectedVersion: version, origin: "shutdown" };
    const command = { ...withdrawal.request, commandId, request, fence: { kind: "version", expectedVersion: version },
      requestFingerprint: runLifecycleRequestFingerprint("pause", request) };
    lifecycleJournal.insertCommand(command);
    lifecycleJournal.insertAudit({ ...withdrawal, request: command, auditId: commandId });
  });
  const transact = reopened.withAuthorityTransaction.bind(reopened);
  const intercept = fault === "missing Pause command" ? vi.spyOn(reopened, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transact(repositories => work({
      ...repositories, commands: { ...repositories.commands, listRunPauses: () => [] },
    }))) : undefined;
  const { workerId } = testWorkerLifetime(reopened, writeFixtureDescriptor.id, 1);
  const command = { commandId: randomUUID(), workflow: writeFixtureDescriptor.id, workerId, runtimeConfig: selectRunRuntime(reopened.authority) };
  assert.deepEqual(service.claimNext(command, () => assert.fail("unexpected execution")), { state: "refused", refusal: { reason: "none-eligible" } });
  assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([released], command.workflow), false);
  intercept?.mockRestore();
  if (fault === "complete") assert.deepEqual(runs.get(runId)?.lifecycle, latest.lifecycle);
  else {
    assert.deepEqual(runs.get(runId), released);
    assert.deepEqual(parkedIntent(reopened), pending);
  }
  assert.deepEqual(commandAudits.findByCommand(prior.commandId), audit);
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(world.events, []);
});
it("binds executor acknowledgment to the Pause remaining when the claim is released", async () => {
  const { harness, intent } = await queueCheck("original");
  const { database, world } = harness;
  const attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const transact = database.withAuthorityTransaction.bind(database);
  const transaction = vi.spyOn(database, "withAuthorityTransaction");
  let replacement: RunRecord | undefined;
  try {
    const report = await harness.resume(undefined, async () => {
      const run = database.authority.runs.get(runId);
      if (run?.lifecycle.state !== "validating" || run.pause) return;
      operatorEdit(harness, "pause");
      transaction.mockImplementationOnce(<Result>(work: (repositories: AuthorityRepositories) => Result) => {
        operatorEdit(harness, "resume");
        replacement = operatorEdit(harness, "pause");
        return transact(work);
      });
    });
    assert.deepEqual(report.outcomes[0], { state: "abandoned", runId, reason: "paused" });
    assert.ok(replacement?.pause);
    const released = database.authority.runs.get(runId);
    assert.ok(released?.pause?.state === "paused");
    assert.equal(released.pause.commandId, replacement.pause.commandId);
    const expected = lifecycleCommandId("executor-pause", { runId, generation: released.claimGeneration, commandId: released.pause.commandId });
    assert.equal(database.authority.lifecycleJournal.findRunRevision(runId, released.version)?.commandId, expected);
    assert.deepEqual(database.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.deepEqual(world.events, []);
  } finally { transaction.mockRestore(); }
});
it("reads the Check version and applies validation and running under the same authority transaction", async () => {
  const { harness } = await queueCheck("original");
  const transition = Reflect.get(RunRecordService.prototype, "workerTransition");
  assert.ok(transition);
  const transactions: boolean[] = [];
  const worker = vi.spyOn(RunRecordService.prototype, "workerTransition").mockImplementation(function (this: RunRecordService, input) {
    transactions.push(harness.database.hasOpenTransaction());
    return transition.call(this, input);
  });
  try {
    await shutdown(harness, harness.database, "running", "operator");
    assert.deepEqual(transactions, [true, true]);
  } finally { worker.mockRestore(); }
});
it.each(origins)("requires the latest %s park and every earlier held Check on claim and cold startup", origin => exerciseCheck(origin, false));
it("keeps the advancing Pause through two shutdowns and reopens before Resume, held claim and cold restore", () => exerciseCheck("original", true));
it.each(["validating", "running"] as const)("authenticates a Check paused while %s through held claim and cold restoration", boundary =>
  exerciseCheck("original", true, boundary));
it.each(["operator", "sign-out"] as const)("keeps a claimed %s Pause through reopen and prior Check recovery", async source => {
  await exerciseCheck("original", true, "running", source);
  await exerciseCheck("original", false, "validating", source);
});
it("authenticates the park behind a Check paused by profile sign-out", () => exerciseCheck("original", false, undefined, "sign-out"));
it.each(["shutdown", "operator", "sign-out"] as const)("allows manual Resume of a claimed %s Check without a launch hold", source => resumeWithoutHold(source, "validating"));
async function resumeWithoutHold(source: PauseOrigin, boundary: Boundary) {
  const { reopened, operator, clock, world, cold, workers, latest, intent, sibling } = await reopenPausedCheck("original", false, boundary, { live: true, source });
  const { runs, writeAttempts } = reopened.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause);
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  assert.equal(attempts.length, 1);
  assert.equal(operator.execute({ family: "run", type: "resume", commandId: randomUUID(), target: { runId, expectedVersion: paused.version },
    requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard" }).state, "applied");
  await cold();
  requireStoppedPool(await workers.pool.stopAll("shutdown"));
  assert.deepEqual(runs.get(runId)?.lifecycle, latest.lifecycle);
  assert.deepEqual(runs.get(sibling.envelope.runId), sibling);
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(world.events, []);
}
async function exerciseCheck(origin: typeof origins[number], twice: boolean, boundary?: Boundary, source: PauseOrigin = "shutdown") {
  const fixture = await reopenPausedCheck(origin, twice, boundary, { source });
  const { reopened, operator, clock, check, prior, latest, intent, claim, cold, lostClaimId, proof, workers, sibling, world } = fixture;
  const { runs, writeAttempts, commandAudits, timelineEvents } = reopened.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.origin === source);
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.writeAttemptId, intent.currentAttemptId);
  const priorAudit = commandAudits.findByCommand(prior.commandId);
  assert.ok(priorAudit);
  const edit = (type: "resume" | "rename", expectedVersion: number) => operator.execute({
    family: "run", type, commandId: randomUUID(), target: { runId, expectedVersion },
    requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    ...(type === "rename" ? { payload: { displayName: "Reviewed check" } } : {}),
  });
  const resume = edit("resume", paused.version);
  assert.equal(resume.state, "applied");
  const resumed = runs.get(runId);
  assert.ok(resumed && !resumed.pause);
  const beforeResumeCheck = reopened.withAuthorityTransaction.bind(reopened);
  for (const fault of ["missing", "versions", "scope", "identity"]) {
    const intercept = vi.spyOn(reopened, "withAuthorityTransaction").mockImplementation(
      <Result>(work: (repositories: AuthorityRepositories) => Result) => beforeResumeCheck(repositories => work({
        ...repositories, commandAudits: { ...repositories.commandAudits, findByCommand: id => {
          const audit = repositories.commandAudits.findByCommand(id);
          if (id !== resume.commandId || audit?.result.state !== "applied") return audit;
          if (fault === "missing") return undefined;
          if (fault === "versions") return { ...audit, versionChanges: [] };
          if (fault === "identity") return { ...audit, result: { ...audit.result, commandId: prior.commandId } };
          return { ...audit, result: { ...audit.result, affectedTargets: [] } };
        } },
      })));
    try {
      assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
      await cold(false);
      assert.deepEqual(runs.get(runId), resumed);
      assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
      assert.deepEqual(runs.get(fixture.sibling.envelope.runId), fixture.sibling);
      assert.deepEqual(world.events, origin === "probe" ? ["probe"] : []);
    } finally { intercept.mockRestore(); }
  }
  if (boundary === "running" || boundary === "withdraw" || boundary === "raced") assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
  else await cold();
  const restored = runs.get(runId);
  assert.ok(restored?.lifecycle.state === "parked-write");
  assert.deepEqual(restored.lifecycle, latest.lifecycle);
  const rename = edit("rename", restored.version);
  assert.equal(rename.state, "applied");
  const again = check(restored.version + 1);
  assert.equal(operator.execute(again).state, "applied");
  const queued = runs.get(runId);
  const pending = parkedIntent(reopened);
  assert.ok(queued?.lifecycle.state === "queued");
  assert.equal(pending.status, "parked");
  assert.ok(pending.recheck);
  const audit = commandAudits.findByCommand(again.commandId);
  const timeline = timelineEvents.page({ runId });
  assert.ok(audit);
  const parks = timeline.filter(event => event.payload.kind === "write-parked");
  assert.equal(parks.length, ["original", "read-back"].includes(origin) ? 1 : 2);
  const owner = parks.at(-1);
  assert.ok(owner);
  const restoreId = lifecycleCommandId("held-write-recheck", { runId, version: queued.version });
  const transaction = reopened.withAuthorityTransaction.bind(reopened);
  const hiddenAudits = new Map<string, string>([
    ...proof,
    ["pause", paused.pause.commandId],
    ["resume", lifecycleCommandId("operator-resume", resume.commandId)],
    ["rename", lifecycleCommandId("operator-rename", rename.commandId)],
    ["transition", lifecycleCommandId("write-recheck", prior.commandId)],
    ["restore", lifecycleCommandId("held-write-recheck", { runId, version: resumed.version })],
  ]);
  if (["lost claim", "crash"].includes(origin)) hiddenAudits.set("owner", lostClaimId);
  else hiddenAudits.set("owner", lifecycleCommandId("sequencer-transition", { runId, generation: latest.claimGeneration, version: latest.version - 1 }));
  const resumeAudit = commandAudits.findByCommand(resume.commandId);
  assert.ok(resumeAudit?.result.state === "applied");
  for (const fault of ["missing", "stale", "shared", "cancelled", "hidden park", ...claimFaults, ...hiddenAudits.keys(), ...(origin === "probe" ? ["missing probe finish"] : [])]) {
    const hidden = hiddenAudits.get(fault);
    const intercept = vi.spyOn(reopened, "withAuthorityTransaction").mockImplementation(
      <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
        ...repositories,
        runStateFacts: { ...repositories.runStateFacts, list: id => corruptClaim(repositories.runStateFacts.list(id), fault, latest.claimGeneration) },
        timelineEvents: { ...repositories.timelineEvents, page: input => repositories.timelineEvents.page(input)
          .filter(event => fault !== "hidden park" || event.eventId !== owner.eventId) },
        commands: { ...repositories.commands, listRunWriteAnswers: id => {
          const answers = repositories.commands.listRunWriteAnswers(id);
          return fault === "shared" ? [...answers, ...answers.filter(answer => answer.commandId === prior.commandId)] : answers;
        } },
        commandAudits: { ...repositories.commandAudits, get: id => {
          if (id === priorAudit.auditId && fault === "missing") return undefined;
          if (id === priorAudit.auditId && fault === "stale") return audit;
          if (id === priorAudit.auditId && fault === "cancelled") {
            const digest = intent.bindingProofDigest;
            return { ...priorAudit, cancelledSave: { before: intent, attemptDigest: digest, attemptsDigest: digest, receiptDigest: digest, runDigest: digest } };
          }
          return repositories.commandAudits.get(id);
        } },
        lifecycleJournal: { ...repositories.lifecycleJournal, findAuditByCommand: id => id === hidden ? undefined : repositories.lifecycleJournal.findAuditByCommand(id) },
      })));
    try {
      assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
      assert.deepEqual(runs.get(runId), queued, fault);
      await cold(false);
      assert.equal(reopened.authority.lifecycleJournal.findAuditByCommand(restoreId), undefined);
      assert.deepEqual(runs.get(sibling.envelope.runId), sibling);
      assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
      assert.deepEqual(runs.get(runId), queued, fault);
      assert.deepEqual(parkedIntent(reopened), pending, fault);
    } finally {
      intercept.mockRestore();
    }
  }
  assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
  assert.ok(reopened.authority.lifecycleJournal.findAuditByCommand(restoreId));
  const final = runs.get(runId);
  assert.ok(final);
  assert.deepEqual(final.lifecycle, latest.lifecycle);
  assert.equal(final.version, queued.version + 1);
  assert.equal(final.displayName, "Reviewed check");
  assert.equal(final.claimGeneration, paused.claimGeneration);
  const retained = parkedIntent(reopened);
  assert.ok(retained.status === "parked" && retained.recheck === undefined);
  assert.equal(retained.currentAttemptId, intent.currentAttemptId);
  const repeat = check(final.version);
  assert.equal(operator.execute(repeat).state, "applied");
  const repeated = runs.get(runId);
  assert.ok(repeated?.lifecycle.state === "queued");
  const repeatedIntent = parkedIntent(reopened);
  const missingFirst = vi.spyOn(reopened, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
      ...repositories, lifecycleJournal: { ...repositories.lifecycleJournal,
        findAuditByCommand: id => id === hiddenAudits.get("restore") ? undefined : repositories.lifecycleJournal.findAuditByCommand(id) },
    })));
  try {
    assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
    await cold(false);
    assert.deepEqual(runs.get(runId), repeated);
    assert.deepEqual(parkedIntent(reopened), repeatedIntent);
  } finally { missingFirst.mockRestore(); }
  await cold();
  requireStoppedPool(await workers.pool.stopAll("shutdown"));
  assert.deepEqual(runs.get(sibling.envelope.runId), sibling);
  assert.deepEqual(runs.get(runId)?.lifecycle, latest.lifecycle);
  assert.deepEqual(commandAudits.findByCommand(resume.commandId), resumeAudit);
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(commandAudits.findByCommand(prior.commandId), priorAudit);
  assert.deepEqual(commandAudits.findByCommand(again.commandId), audit);
  assert.deepEqual(timelineEvents.page({ runId }), timeline);
  assert.deepEqual(world.events, origin === "probe" ? ["probe"] : []);
  assert.deepEqual(reopened.authority.writeIntents.listByRun(runId), [parkedIntent(reopened)]);
}
it.each(["cold", "held"] as const)("restores a settled worker Resume through %s recovery", async recovery => {
  const { harness, intent, latest } = await queueCheck("original");
  const { database, clock, world } = harness;
  let resume: (() => Promise<void>) | undefined;
  const attempts = database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const report = await harness.resume(undefined, async () => {
    const run = database.authority.runs.get(runId);
    if (run?.lifecycle.state === "running" && !run.pause) resume = await withdrawWorkerPause(harness, false);
  });
  assert.equal(report.outcomes[0]?.state, "abandoned");
  assert.ok(resume);
  const paused = database.authority.runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const input = { clock, path: harness.profile.path, resolve: () => writeFixtureDescriptor };
  checkResumeSources(input, paused, paused.envelope.workflow, []);
  await resume();
  const queued = database.authority.runs.get(runId);
  assert.ok(queued && !queued.pause);
  const sources = database.authority.commands.listRunResumes(runId, queued.version - 1, true);
  assert.equal(sources.length, 1);
  checkResumeSources({ ...input, recovery }, queued, queued.envelope.workflow, sources.map(s => s.commandId));
  const reopened = harness.restart().database;
  assert.deepEqual(reopened.authority.runs.get(runId)?.lifecycle, latest.lifecycle);
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(world.events, []);
});
