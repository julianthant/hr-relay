import { checkResumeSources } from "../../../support/helpers/backend/held-check-interrupts.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { authenticateDescendantHome } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { descendantPauseCommandId, lifecycleCommandId } from "../../../../src/rules/commands/lifecycle-command-id.js";
import { RunLifecycleRefusedError } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { IsoInstantSchema, PositiveIntSchema, RunIdSchema, type RunId } from "../../../../src/rules/identity/ids.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { buildGateParkSection } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import type { RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail-types.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { assertLogoutResourcesClosed, assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { childPrerequisiteModules, childSaveAndFileBatch, childSaveAndFileOwner, childSaveAndFilePair } from "../../../support/fixtures/child-execution-write-workflow.js";
import { Plan1Input } from "../../../support/fixtures/plan1-operation-workflows.js";
import { testAdmittedWorker, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { createWriteFixtureWorld, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { shiftAuditedVersion } from "../../../support/helpers/backend/stored-proof-edit.js";
import { heldStopEvidence, type StopAudit } from "../../../support/helpers/backend/held-stop-evidence.js";
import { reachedHooks } from "../../../support/helpers/backend/reached-hooks.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";

const world = createRunExecutorTestWorld();
const { hook, assertReached } = reachedHooks();
afterEach(async () => {
  try {
    await world.cleanup();
  } finally {
    assertReached();
  }
});

async function parkedSave({ descriptor }: Pick<typeof childSaveAndFileBatch, "descriptor">, stopDuringSave: boolean) {
  const driver = createWriteFixtureWorld();
  const { stores, modules } = childPrerequisiteModules(driver);
  const h = await world.executorHarness({ descriptor, stores, sessions: writeFixtureSessions(driver) });
  const { database, clock, path, profile } = h.authority;
  const sequencer = createWriteSequencer({ lifecycle: h.deps.lifecycle, stores, authority: database, sessions: h.manager,
    emitter: h.deps.emitter, clock, ids: { uuid: randomUUID }, scheduler: h.scheduler, taskDeadlineMs: 60_000,
    operator: "local-operator", log: h.deps.log });
  const descriptors = [descriptor, childSaveAndFileBatch.descriptor, ...modules.map(module => module.descriptor)];
  const resolve = (id: string) => descriptors.find(candidate => candidate.id === id);
  const execution = canonicalChildExecution({ ...h.deps, writeSequencer: sequencer }, database, path, resolve);
  const root = execution.start(descriptor, { emplId: WRITE_FIXTURE_EID, text: "Synthetic filing", mode: "ok" }, { dryRun: false });
  const { runs, writeIntents, writeAttempts } = database.authority;
  const now = clock.now().toISOString();
  const command = { family: "run", source: "dashboard", requestedBy: "local-operator", requestedAt: now } as const;
  const current = (id = root.envelope.runId) => {
    const run = runs.get(id);
    assert.ok(run);
    return run;
  };
  const control = (type: "cancel" | "pause" | "resume", id = root.envelope.runId) => {
    const commandId = randomUUID();
    assert.equal(execution.kernel.execute({ ...command, commandId, type, target: { runId: id, expectedVersion: current(id).version } }).state, "applied");
    return commandId;
  };
  const stop = () => control("cancel");
  const step = () => execution.step(root, world.SIGNAL);
  driver.probeResults.push(absentProbeEvidence(now));
  const lose = hook("the lost save response", () => { if (stopDuringSave) stop(); }, "Save response lost");
  driver.afterCommitClickBeforeTaskSettlement = async () => { lose(); };
  let stepped = await step();
  const sibling = runs.listChildren(root.envelope.runId).find(child => Plan1Input.parse(child.input.parsed.value).emplId !== WRITE_FIXTURE_EID)?.envelope.runId;
  if (sibling) control("pause", sibling);
  for (let steps = 1; steps < 3 && stepped.outcome.state === "yielded-delegation"; steps++) stepped = await step();
  assert.equal(stepped.outcome.state, "parked-write");
  delete driver.afterCommitClickBeforeTaskSettlement;
  const { runId } = stepped.run.envelope;
  const member = current(runId);
  assert.ok(member.lifecycle.state === "parked-write");
  const original = writeIntents.get(member.lifecycle.writeIntentId);
  assert.ok(original?.status === "parked");

  const answer = (saved: boolean) => {
    const member = current(runId), intent = writeIntents.get(original.writeIntentId);
    assert.ok(intent?.status === "parked");
    const payload = { occurrenceKeyDigest: intent.idempotencyKeyDigest };
    const target = { runId, expectedVersion: member.version, writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId,
      intentGeneration: intent.generation, bindingProofDigest: intent.bindingProofDigest };
    assert.equal(execution.kernel.execute({ ...command, commandId: randomUUID(), target,
      ...(saved ? { type: "recheck-write", payload: { ...payload, operatorConfirmedSaved: true } } : { type: "resolve-write-absent", payload }) }).state, "applied");
    driver.probeResults.push(saved ? { state: "present", proof: { transactionId: "T123456" } } : absentProbeEvidence(now));
  };
  const markFailed = () => execution.kernel.execute({ ...command, commandId: randomUUID(), type: "fail-read-back",
    target: { runId, expectedVersion: current(runId).version, writeIntentId: original.writeIntentId, writeAttemptId: original.currentAttemptId,
      intentGeneration: original.generation, bindingProofDigest: original.bindingProofDigest },
    payload: { occurrenceKeyDigest: original.idempotencyKeyDigest } });
  const notSavedChoice = () => {
    const response = buildGateParkSection({ runReader: execution.lifecycle, descriptors: { resolve },
      authority: { getWriteIntent: (id: string) => writeIntents.get(id) }, timeline: database.authority.timelineEvents,
      projection: { runFold: () => undefined, runLogSnapshot: () => ({ entries: [] }) },
      canonical: { reader: execution.lifecycle, database, descriptors: { resolve } } } as unknown as RunDetailQueryDeps, runId, "parked-write");
    assert.ok(response.section === "parked-write");
    const option = response.payload.decision?.options.find(({ id }) => id === "not-saved");
    assert.ok(option);
    return { label: option.label, confirm: option.confirm?.body };
  };
  const claimRoot = (poolIndex = 1) => {
    const runtime = database.authority.runtimeConfig.get();
    assert.ok(runtime);
    const { generation, settingsRevision, settingsFingerprint, configFingerprint } = runtime;
    const { workerId } = testWorkerLifetime(database, descriptor.id, poolIndex);
    return execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId,
      runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } });
  };
  const assertCancelled = (id = root.envelope.runId) => {
    const { lifecycle } = current(id);
    assert.ok(lifecycle.state === "terminal" && lifecycle.outcome === "cancelled", JSON.stringify(lifecycle));
  };
  const clicks = () => driver.events.filter(event => event.startsWith("commit-click:")).length;
  const assertNothingFiledAgain = () => {
    assertCancelled(runId);
    const settled = writeIntents.get(original.writeIntentId);
    assert.ok(settled?.status === "retryable" && settled.settlement.state === "operator-confirmed-absent");
    assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
    assert.equal(clicks(), 1);
    assert.deepEqual(runs.listChildren(runId), []);
  };
  const assertWaitingAfterStop = () => {
    const member = current(runId), intent = writeIntents.get(original.writeIntentId);
    assert.ok(member.lifecycle.state === "parked-write", JSON.stringify(member.lifecycle));
    assert.equal(member.lifecycle.message, "The run stopped before saving again. Answer again to check it.");
    assert.deepEqual([current().cancelRequested, member.cancelRequested], [true, true]);
    assert.ok(intent?.status === "parked" && intent.recheck === undefined);
    assert.equal(intent.currentAttemptId, original.currentAttemptId);
    assert.equal(notSavedChoice().label, "Not saved");
    assert.equal(clicks(), 1);
  };
  const settleRoot = (poolIndex?: number) => {
    for (let claims = 0; current().lifecycle.state !== "terminal"; claims++) {
      assert.ok(claims < 3, "the stopped root must settle");
      assert.deepEqual(claimRoot(poolIndex), { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
    }
    assertCancelled();
  };
  const stopEvidence = (stopId: string) => heldStopEvidence({ database, runId, current: id => current(RunIdSchema.parse(id)), resolve }, stopId);
  return { driver, database, clock, path, profile, descriptor, resolve, execution, runId, sibling, intent: original, current, control, stop, step, answer, markFailed, assertCancelled,
    notSavedChoice, clicks, assertNothingFiledAgain, assertWaitingAfterStop, claimRoot, settleRoot, stopEvidence };
}

it("keeps the answered member's receipt and finishes the stopped batch without admitting a filing", async () => {
  const f = await parkedSave(childSaveAndFileBatch, true);
  assert.equal(f.current(f.runId).cancelRequested, true);
  f.answer(true);

  assert.equal((await f.step()).outcome.state, "abandoned");
  f.assertCancelled(f.runId);
  const { writeIntents, writeAttempts, runs, delegationManifests } = f.database.authority;
  assert.equal(writeIntents.get(f.intent.writeIntentId)?.status, "committed");
  assert.deepEqual(writeIntents.getPublication(f.intent.writeIntentId)?.ledger.proof.value, { transactionId: "T123456" });
  assert.equal(writeAttempts.listByIntent(f.intent.writeIntentId).length, 1);
  assert.equal(f.clicks(), 1);
  assert.deepEqual(runs.listChildren(f.runId), []);
  assert.deepEqual(delegationManifests.listByParentRun(f.runId), []);
  f.settleRoot();
});

it.each([["batch", childSaveAndFileBatch], ["cascading grandparent", childSaveAndFileOwner("cascade")]] as const)(
  "saves nothing again when Not saved is answered under a stopped %s", async (_name, compiled) => {
    const f = await parkedSave(compiled, true);
    const choice = f.notSavedChoice();
    assert.equal(choice.label, "Not saved");
    assert.match(choice.confirm ?? "", /Files nothing; the batch was stopped\.$/u);
    f.answer(false);

    assert.equal((await f.step()).outcome.state, "abandoned");
    f.assertNothingFiledAgain();
    f.settleRoot();
  });

it("lets Relay close after a stopped batch ended on a proved absence, but not before", async () => {
  const f = await parkedSave(childSaveAndFileBatch, true);
  const { custody } = f.database;
  f.answer(false);
  assert.throws(() => assertShutdownResourcesClosed(custody.readProfileResourceCustody()), /profile-shutdown-custody-unproved/u);
  assert.equal((await f.step()).outcome.state, "abandoned");
  f.assertNothingFiledAgain();
  f.settleRoot();

  const facts = custody.readProfileResourceCustody();
  assert.doesNotThrow(() => assertShutdownResourcesClosed(facts));
  assert.deepEqual(facts.provedAbsentWriteAttempts, [f.intent.currentAttemptId]);
  assert.throws(() => assertShutdownResourcesClosed({ ...facts, runs: facts.runs.filter(run => run.envelope.runId !== f.runId) }),
    /profile-shutdown-custody-unproved/u);
  assert.doesNotThrow(() => assertLogoutResourcesClosed(facts));
  assert.throws(() => assertLogoutResourcesClosed({ ...facts, provedAbsentWriteAttempts: [] }), /credential-maintenance-custody-unproved/u);
});

it.each([["batch that was not stopped", childSaveAndFileBatch, false], ["stopped grandparent that does not cascade", childSaveAndFileOwner("independent"), true]] as const)(
  "saves again when Not saved is answered under a %s", async (_name, compiled, stopped) => {
    const f = await parkedSave(compiled, stopped);
    const choice = f.notSavedChoice();
    assert.equal(choice.label, "Not saved, write it again");
    assert.match(choice.confirm ?? "", /files only if the write is absent\.$/u);
    f.answer(false);

    assert.equal((await f.step()).outcome.state, "yielded-delegation");
    assert.equal(f.database.authority.writeIntents.get(f.intent.writeIntentId)?.status, "committed");
    assert.equal(f.database.authority.writeAttempts.listByIntent(f.intent.writeIntentId).length, 2);
    assert.equal(f.clicks(), 2);
  });

it("saves nothing again when the batch is stopped between the settled absence and the save", async () => {
  const f = await parkedSave(childSaveAndFileBatch, false);
  f.answer(false);
  f.driver.onPrepare = hook("Stop of the batch before the new save", () => {
    assert.equal(f.database.authority.writeIntents.get(f.intent.writeIntentId)?.status, "parked");
    f.stop();
  });

  assert.equal((await f.step()).outcome.state, "parked-write");
  f.assertWaitingAfterStop();
  f.answer(false);
  delete f.driver.onPrepare;
  assert.equal((await f.step()).outcome.state, "abandoned");
  f.assertNothingFiledAgain();
  f.settleRoot();
});

it.each([["the look-up", "onProbe"], ["the new save", "onPrepare"]] as const)(
  "settles the member as saved when Saved is answered after the batch is stopped at %s", async (_name, moment) => {
    const f = await parkedSave(childSaveAndFileBatch, false);
    f.answer(false);
    f.driver[moment] = hook(`Stop of the batch at ${moment}`, f.stop);
    assert.equal((await f.step()).outcome.state, "parked-write");
    f.assertWaitingAfterStop();
    delete f.driver[moment];
    f.driver.probeResults.length = 0;
    f.answer(true);

    assert.equal((await f.step()).outcome.state, "abandoned");
    f.assertCancelled(f.runId);
    const { writeIntents, writeAttempts, runs } = f.database.authority;
    assert.equal(writeIntents.get(f.intent.writeIntentId)?.status, "committed");
    assert.equal(writeAttempts.listByIntent(f.intent.writeIntentId).length, 1);
    assert.equal(f.clicks(), 1);
    assert.deepEqual(runs.listChildren(f.runId), []);
    f.settleRoot();
  });

it("cancels the member after a crash between its cancel request and its terminal write", async () => {
  const f = await parkedSave(childSaveAndFileBatch, true);
  f.answer(false);
  const terminalize = vi.spyOn(f.execution.lifecycle, "terminalize").mockImplementation(() => { throw new Error("worker exited"); });
  try {
    await assert.rejects(f.step());
  } finally {
    terminalize.mockRestore();
  }
  const interrupted = f.current(f.runId);
  assert.equal(interrupted.cancelRequested, true);
  const claim = runClaim(interrupted);
  assert.ok(claim);

  testAdmittedWorker(f.database, f.clock, { path: f.path, workflow: f.descriptor.id, poolIndex: 2, browserSystems: ["ucpath"] });
  const { machine, admission } = f.profile;
  const lock = machine.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  reconcileExitedWorker({ machine, admission, database: f.database, clock: f.clock, lifecycle: f.execution.lifecycle, lock, workerId: claim.workerId });
  f.assertNothingFiledAgain();
  f.settleRoot(2);
});

it.each([["running", false], ["stopped", true]] as const)(
  "counts a member marked as failed as failed for its %s batch and saves nothing again", async (_name, stopped) => {
    const f = await parkedSave(childSaveAndFileBatch, stopped);
    assert.equal(f.markFailed().state, "applied");
    assert.deepEqual(f.claimRoot(), { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });

    const { lifecycle } = f.current(f.runId);
    assert.ok(lifecycle.state === "terminal" && lifecycle.outcome === "failed", JSON.stringify(lifecycle));
    assert.equal(f.database.authority.writeIntents.get(f.intent.writeIntentId)?.status, "parked");
    if (stopped) f.settleRoot();
    else {
      assert.equal((await f.step()).outcome.state, "failed");
      const root = f.current().lifecycle;
      assert.ok(root.state === "terminal" && root.outcome === "failed", JSON.stringify(root));
    }
    assert.equal(f.clicks(), 1);
    assert.deepEqual(f.database.authority.runs.listChildren(f.runId), []);
  });

async function damagedChild(stopped: boolean, beforeDamage?: (f: Awaited<ReturnType<typeof parkedSave>>) => void) {
  const f = await parkedSave(childSaveAndFileBatch, stopped);
  assert.equal(f.markFailed().state, "applied");
  beforeDamage?.(f);
  const child = f.current(f.runId);
  const parent = f.current();
  const { writeIntents, writeAttempts } = f.database.authority;
  const intent = writeIntents.get(f.intent.writeIntentId);
  assert.ok(intent?.status === "parked" && intent.recheck !== undefined);
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  using raw = new DatabaseSync(f.path);
  shiftAuditedVersion(raw, intent.recheck.commandId, -1);
  const unchanged = () => {
    assert.deepEqual(f.current(f.runId), child);
    assert.deepEqual(writeIntents.get(intent.writeIntentId), intent);
    assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.equal(f.clicks(), 1);
  };
  return { f, child, parent, unchanged };
}

it.each([["running", false], ["stopped", true]] as const)(
  "claims another batch past a damaged child of a %s batch", async (_name, stopped) => {
    const { f, child, parent, unchanged } = await damagedChild(stopped);
    const { database, descriptor } = f;
    assert.equal(database.withAuthorityReadSnapshot(() => authenticateDescendantHome(database.authority, child, descriptor.id)), false,
      "the damaged child must not ask for a worker");
    assert.deepEqual(f.claimRoot(), { state: "refused", refusal: { reason: "none-eligible" } });
    f.clock.advanceWall(1000);
    const next = f.execution.start(descriptor, { emplId: "10812346", text: "Next filing", mode: "ok" }, { dryRun: false });
    const result = f.claimRoot();
    assert.ok(result.state === "applied" && "run" in result);
    assert.equal(result.run.envelope.runId, next.envelope.runId);
    assert.deepEqual(f.current(), parent);
    unchanged();
  });

it("resumes a batch without its damaged child and refuses to resume that child by name", async () => {
  const { f, unchanged } = await damagedChild(false, ({ execution, current, runId }) => {
    const rootPauseId = randomUUID();
    const root = current().envelope.runId;
    for (const [id, commandId] of [[root, rootPauseId], [runId, descendantPauseCommandId(rootPauseId, runId)]] as const) {
      assert.equal(execution.lifecycle.pause({ commandId, runId: id, expectedVersion: current(id).version }).state, "applied");
    }
  });
  const resume = (id: typeof f.runId) => f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "resume", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: id, expectedVersion: f.current(id).version } });
  const resumed = resume(f.current().envelope.runId);
  assert.equal(resumed.state, "applied", JSON.stringify(resumed));
  assert.equal(f.current().pause, undefined);
  unchanged();
  const refused = resume(f.runId);
  assert.ok(refused.state === "rejected");
  assert.equal(refused.message, `Could not resume the run: the Mark as failed record for run ${f.runId} is damaged.`);
  unchanged();
});

it.each(["cold", "held"] as const)("withdraws a delegated Check pause and resumes its replacement before %s recovery", async recovery => {
  const f = await parkedSave(childSaveAndFileBatch, false);
  const { runs, writeAttempts, writeIntents } = f.database.authority;
  const attempts = writeAttempts.listByIntent(f.intent.writeIntentId);
  const rootId = f.current().envelope.runId;
  f.answer(true);
  const claimed = f.claimRoot();
  assert.ok(claimed.state === "applied" && claimed.run.envelope.runId === f.runId);
  const claim = runClaim(claimed.run);
  assert.ok(claim);
  const source = { requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), source: "dashboard" };
  const pause = () => {
    const runtime = f.database.authority.runtimeConfig.get();
    assert.ok(runtime);
    const targets = runs.listNonTerminal().map(run => ({ runId: run.envelope.runId, expectedVersion: run.version }));
    assert.equal(f.execution.kernel.execute({ ...source, family: "application", type: "pause-all", commandId: randomUUID(),
      target: { runtimeGeneration: runtime.generation }, payload: { targets } }).state, "applied");
    const root = f.current(), member = f.current(f.runId);
    assert.ok(root.pause && member.pause?.state === "requested");
    assert.equal(member.pause.commandId, descendantPauseCommandId(root.pause.commandId, f.runId));
    return member.pause.commandId;
  };
  const resume = () => {
    const commandId = randomUUID();
    assert.equal(f.execution.kernel.execute({ ...source, family: "run", type: "resume", commandId,
      target: { runId: rootId, expectedVersion: f.current().version } }).state, "applied");
    const child = f.current(f.runId);
    assert.equal(child.pause, undefined);
    assert.equal(f.database.authority.lifecycleJournal.findRunRevision(f.runId, child.version)?.commandId,
      lifecycleCommandId("delegated-resume", { commandId, runId: f.runId }));
    return commandId;
  };
  const first = pause();
  const withdrawal = resume();
  const commandId = pause();
  assert.notEqual(commandId, first);
  assert.equal(f.execution.lifecycle.acknowledgePause({ runId: f.runId, claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
    commandId: lifecycleCommandId("executor-pause", { runId: f.runId, generation: claim.claimGeneration, commandId }) }).state, "applied");
  checkResumeSources(f, f.current(f.runId), f.descriptor.id, [withdrawal]);
  const settled = resume();
  const root = f.current();
  checkResumeSources({ ...f, recovery }, f.current(f.runId), f.descriptor.id, [withdrawal, settled]);
  assert.deepEqual(f.current(), root);
  assert.equal(f.current(f.runId).lifecycle.state, "parked-write");
  assert.deepEqual(writeAttempts.listByIntent(f.intent.writeIntentId), attempts);
  const retained = writeIntents.get(f.intent.writeIntentId);
  assert.ok(retained?.status === "parked" && retained.currentAttemptId === f.intent.currentAttemptId);
  assert.equal(f.clicks(), 1);
});

type Filing = Awaited<ReturnType<typeof parkedSave>>;
const recoveries = ["cold", "held"] as const;

function requeueLost(f: Filing, runId: RunId) {
  const run = f.current(runId), claim = runClaim(run);
  assert.ok(claim);
  return f.execution.lifecycle.requeue({ commandId: randomUUID(), runId, expectedVersion: run.version, cause: "recovery",
    claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration } });
}

function loseClaim(f: Filing) {
  const lost = requeueLost(f, f.runId);
  assert.ok(lost.state === "recovery-required" && lost.parked);
}

async function stopDuringCheck(f: Filing, moment: "onProbe" | "onPrepare", lost = false) {
  const stops: string[] = [];
  f.answer(false);
  f.driver[moment] = hook(`Stop of the batch at ${moment}`, () => {
    stops.push(f.stop());
    if (lost) loseClaim(f);
  }, lost ? new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } }) : undefined);
  await f.step();
  delete f.driver[moment];
  f.driver.probeResults.length = 0;
  if (!lost) f.assertWaitingAfterStop();
  assert.equal(f.current(f.runId).lifecycle.state, "parked-write");
  const [stopId] = stops;
  assert.ok(stopId);
  f.answer(false);
  assert.notEqual(f.current(f.runId).cancelRequested, true);
  assert.equal(f.current().cancelRequested, true);
  return stopId;
}

function recoverStopped(f: Filing, recovery: typeof recoveries[number], commands: readonly string[]) {
  const { writeAttempts } = f.database.authority;
  const root = f.current(), attempts = writeAttempts.listByIntent(f.intent.writeIntentId);
  checkResumeSources({ ...f, recovery }, f.current(f.runId), f.descriptor.id, commands);
  assert.deepEqual(f.current(), root);
  assert.deepEqual(writeAttempts.listByIntent(f.intent.writeIntentId), attempts);
  assert.equal(attempts.length, 1);
  assert.equal(f.clicks(), 1);
  assert.deepEqual(f.database.authority.runs.listChildren(f.runId), []);
}

async function endStopped(f: Filing) {
  assert.equal((await f.step()).outcome.state, "abandoned");
  f.assertNothingFiledAgain();
  f.settleRoot();
}

const stoppedChecks = ([["batch", childSaveAndFileBatch], ["cascading grandparent", childSaveAndFileOwner("cascade")]] as const)
  .flatMap(([name, compiled]) => (["onProbe", "onPrepare"] as const).flatMap(moment => recoveries.map(recovery => ({ name, compiled, moment, recovery }))));

it.each(stoppedChecks)("restores the answered member after Stop of its $name at $moment through $recovery recovery", async ({ compiled, moment, recovery }) => {
  const f = await parkedSave(compiled, false);
  const stopId = await stopDuringCheck(f, moment);
  recoverStopped(f, recovery, [stopId]);
  f.answer(false);
  await endStopped(f);
});

it.each(recoveries)("restores the answered member when its worker is lost after Stop of the batch through %s recovery", async recovery => {
  const f = await parkedSave(childSaveAndFileBatch, false);
  const stopId = await stopDuringCheck(f, "onPrepare", true);
  recoverStopped(f, recovery, [stopId]);
  f.answer(false);
  await endStopped(f);
});

it.each(recoveries)("restores the answered member when the next worker is lost after a stopped batch through %s recovery", async recovery => {
  const f = await parkedSave(childSaveAndFileBatch, false);
  const stopId = await stopDuringCheck(f, "onPrepare");
  assert.equal(f.claimRoot().state, "applied");
  loseClaim(f);
  f.answer(false);
  recoverStopped(f, recovery, [stopId]);
  f.answer(false);
  await endStopped(f);
});

it.each([...recoveries, "worker"] as const)("resumes a paused member of a stopped batch through %s pickup", async recovery => {
  const f = await parkedSave(childSaveAndFileBatch, false);
  const stopId = await stopDuringCheck(f, "onPrepare");
  assert.equal(f.claimRoot().state, "applied");
  const pauseId = f.control("pause", f.runId);
  const member = f.current(f.runId), claim = runClaim(member);
  assert.ok(member.pause?.state === "requested" && claim);
  assert.equal(f.execution.lifecycle.acknowledgePause({ runId: f.runId, claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
    commandId: lifecycleCommandId("executor-pause", { runId: f.runId, generation: claim.claimGeneration, commandId: member.pause.commandId }) }).state, "applied");
  checkResumeSources(f, f.current(f.runId), f.descriptor.id, [stopId, pauseId]);
  const resumeId = f.control("resume", f.runId);
  if (recovery !== "worker") {
    recoverStopped(f, recovery, [stopId, resumeId]);
    f.answer(false);
  }
  await endStopped(f);
});

function stopClaimedSibling(f: Filing, sibling: RunId, progress: boolean) {
  testAdmittedWorker(f.database, f.clock, { path: f.path, workflow: f.descriptor.id, poolIndex: 2, browserSystems: ["ucpath"] });
  f.control("resume", sibling);
  const claimed = f.claimRoot(2);
  assert.ok(claimed.state === "applied" && claimed.run.envelope.runId === sibling);
  const held = runClaim(claimed.run);
  assert.ok(held && claimed.run.lifecycle.state === "claimed");
  f.control("cancel", sibling);
  if (!progress) return;
  const request = { runId: sibling, claim: { workerId: held.workerId, claimGeneration: held.claimGeneration } };
  const { workerId, claimedAt } = claimed.run.lifecycle;
  assert.equal(f.execution.lifecycle.workerTransition({ ...request, commandId: randomUUID(),
    lifecycle: { state: "validating", workerId, claimedAt, heartbeatAt: f.clock.now().toISOString() } }).state, "applied");
  assert.equal(f.execution.lifecycle.renewClaim({ ...request, commandId: randomUUID() }).state, "applied");
}

it.each(["waiting", "ended", "already stopping", "stopping while its worker advances"] as const)("proves the Stop of a batch whose other member was %s", async state => {
  const f = await parkedSave(childSaveAndFilePair, false);
  const { sibling } = f, waiting = state === "waiting", ended = state === "ended", claimed = !waiting && !ended;
  assert.ok(sibling);
  if (claimed) stopClaimedSibling(f, sibling, state !== "already stopping");
  const endId = ended ? f.control("cancel", sibling) : undefined;
  const { version } = f.current(sibling);
  const stopId = await stopDuringCheck(f, "onPrepare");
  assert.equal(f.current(sibling).lifecycle.state === "terminal", !claimed);
  assert.equal(f.current(sibling).version, version + Number(waiting));
  const { proved, audited, withChanges, withSiblingStopAt, inSnapshot, verifySibling, verifyEndedSibling } = f.stopEvidence(stopId);
  if (endId) verifyEndedSibling(sibling, endId);
  assert.deepEqual([proved(), inSnapshot()], [true, true]);
  verifySibling(f.current().envelope.runId, sibling, state);
  if (claimed) {
    const stopAt = (offset: number) => withSiblingStopAt(f.current().envelope.runId, sibling, offset);
    assert.deepEqual([-1, 0, 1].map(stopAt), [true, false, false], "a sibling's earlier Stop must precede the later Stop");
  }
  if (claimed) assert.equal(requeueLost(f, sibling).state, "applied");
  f.assertCancelled(sibling);
  if (ended) assert.equal(f.execution.kernel.execute({ family: "run", type: "rename", source: "dashboard", commandId: randomUUID(),
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: sibling, expectedVersion: f.current(sibling).version },
    payload: { displayName: "Finished sibling" } }).state, "applied");
  assert.equal(proved(), true);
  assert.equal(inSnapshot(), true);
  const { dependencies, lifecycleJournal, runs } = f.database.authority, rootId = f.current().envelope.runId;
  const ofSibling = ({ target }: StopAudit["versionChanges"][number]) => target.family === "run" && target.runId === sibling;
  const cancelId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: sibling });
  const unrecorded = { lifecycleJournal: { ...lifecycleJournal, getCommand: (id: string) => id === cancelId ? undefined : lifecycleJournal.getCommand(id) } };
  for (const overrides of [{}, unrecorded]) assert.equal(withChanges(changes => changes.filter(change => !ofSibling(change)), overrides), ended);
  assert.equal(withChanges(changes => changes.map(change => ofSibling(change)
    ? { ...change, after: PositiveIntSchema.parse(waiting ? change.before : change.before + 1) } : change)), ended);
  assert.equal(audited(audit => ({ ...audit, affectedDependencyIds: audit.affectedDependencyIds.slice(0, 1) })), false);
  const createdAt = IsoInstantSchema.parse("2099-01-01T00:00:00.000Z");
  assert.equal(proved({ runs: { ...runs, listChildren: id => runs.listChildren(id).map(child => ({ ...child, createdAt })) } }), true);
  assert.equal(proved({ runs: { ...runs, listChildren: id => runs.listChildren(id === sibling ? rootId : id) },
    dependencies: { ...dependencies, lifecycleEdgeForChild: (_parentId, id) => dependencies.lifecycleEdgeForChild(rootId, id) } }), false);
  recoverStopped(f, "held", [stopId]);
});
it("leaves a child created after the Stop at the same clock time out of its cascade", async () => {
  const f = await parkedSave(childSaveAndFileBatch, false);
  const stopId = await stopDuringCheck(f, "onPrepare"), rootId = f.current().envelope.runId;
  const later = f.execution.start(f.descriptor, { emplId: "10812346", text: "Next filing", mode: "ok" }, { dryRun: false });
  const { runs } = f.database.authority;
  assert.equal(f.stopEvidence(stopId).proved({ runs: { ...runs,
    listChildren: id => [...runs.listChildren(id), ...(id === rootId ? [f.current(later.envelope.runId)] : [])] } }), true);
});

it("keeps the answered member held when any part of the cascading Stop does not match", async () => {
  const f = await parkedSave(childSaveAndFileOwner("cascade"), false);
  const stopId = await stopDuringCheck(f, "onPrepare");
  const { proved, audited, withChanges } = f.stopEvidence(stopId);
  const { commands, dependencies, lifecycleJournal, runs } = f.database.authority;
  const ownerId = f.current().envelope.runId, batchId = f.current(f.runId).envelope.parent?.runId;
  assert.ok(batchId);
  assert.equal(proved(), true);

  const order = [f.runId, batchId, ownerId];
  const changed = [
    withChanges(() => []),
    withChanges(changes => changes.toReversed()),
    withChanges(changes => [...changes, ...changes.slice(-1)]),
    audited(audit => ({ ...audit, versionChanges: audit.versionChanges.toReversed() })),
    audited(audit => ({ ...audit, affectedDependencyIds: [] })),
    audited(audit => ({ ...audit, affectedDependencyIds: audit.affectedDependencyIds.toReversed() })),
    audited(audit => ({ ...audit, affectedDependencyIds: [...audit.affectedDependencyIds, ...audit.affectedDependencyIds] })),
    audited(audit => ({ ...audit, completedAt: IsoInstantSchema.parse("2000-01-01T00:00:00.000Z") })),
    proved({ commands: { ...commands, get: id => id === stopId ? undefined : commands.get(id) } }),
    proved({ runs: { ...runs, listChildren: () => [] } }),
    proved({ lifecycleJournal: { ...lifecycleJournal,
      claimVersions: id => id === f.runId ? [...lifecycleJournal.claimVersions(id), f.current(f.runId).version] : lifecycleJournal.claimVersions(id) } }),
  ];
  assert.deepEqual(changed, changed.map(() => false));
  for (const [index, id] of order.entries()) {
    assert.equal(withChanges(changes => changes.toSpliced(index, 1)), false, `missing target ${index}`);
    assert.equal(withChanges(changes => changes.map((change, at) => at === index
      ? { ...change, after: PositiveIntSchema.parse(change.after + 1) } : change)), false, `stale target ${index}`);
    const cancelId = lifecycleCommandId("operator-cancel", { commandId: stopId, runId: id });
    assert.equal(proved({ lifecycleJournal: { ...lifecycleJournal,
      getCommand: command => command === cancelId ? undefined : lifecycleJournal.getCommand(command) } }), false, `missing record ${index}`);
  }
  for (const child of [batchId, f.runId]) {
    assert.equal(proved({ dependencies: { ...dependencies, lifecycleEdgeForChild: (parentId, id) => {
      const edge = dependencies.lifecycleEdgeForChild(parentId, id);
      return edge && id === child ? { ...edge, policy: { ...edge.policy, cascadeCancel: "independent" } } : edge;
    } } }), false);
  }
  assert.equal(proved(), true);
  recoverStopped(f, "cold", [stopId]);
});
