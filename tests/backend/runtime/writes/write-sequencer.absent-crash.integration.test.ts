import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { randomUUID } from "node:crypto";
import { runClaim } from "../../../../src/models/run/record.js";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { reconcileExitedWorker, reconcileStoppedLogout } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { absentProbeEvidence, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKER_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { parkedSection } from "../../../support/helpers/backend/parked-write-section.js";
import { crashInput, startAfterCrash } from "../../../support/helpers/backend/startup-crash.js";
import { reachedHooks } from "../../../support/helpers/backend/reached-hooks.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
const { hook, assertReached } = reachedHooks();
afterEach(async () => {
  try {
    await cleanup();
  } finally {
    assertReached();
  }
});

type World = Awaited<ReturnType<typeof roundTrip>>;
const recoveries = ["the next start", "the worker's exit", "a sign-out"] as const;

function signOut({ database, clock, profile }: World) {
  const operationId = randomUUID(), now = clock.now().toISOString();
  const requests = database.authority.runs.listNonTerminal().flatMap(run => {
    const claim = runClaim(run), { runId } = run.envelope;
    return claim === undefined ? [] : [{ commandId: lifecycleCommandId("logout-crash", { operationId, runId, version: run.version }),
      runId, expectedVersion: run.version, claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now }];
  });
  reconcileStoppedLogout(database, LogoutOperationSchema.parse({ schemaVersion: 3, kind: "logout", operationId, profileId: randomUUID(),
    sessionGeneration: 1, source: { database: { device: "1", inode: "1" } }, at: now, phase: "cancelling",
    settlement: { phase: "prepared", stoppedAt: now, processId: process.pid, before: "a".repeat(64), requests } }), profile.lifetime);
}

function recover(h: World, at: typeof recoveries[number]) {
  if (at === "a sign-out") return signOut(h);
  if (at === "the next start") startAfterCrash(h);
  else reconcileExitedWorker({ ...crashInput(h), workerId: WRITE_FIXTURE_WORKER_ID });
}

function storedRun(h: World) {
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run);
  return run;
}

function waitingSave(h: World) {
  const intent = parkedIntent(h.database);
  assert.ok(intent.status === "parked", `the save is ${intent.status}`);
  return intent;
}

function answer(h: World, type: "recheck-write" | "resolve-write-absent") {
  const intent = waitingSave(h);
  assert.equal(h.kernel.execute(resolutionCommand(type, { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: storedRun(h).version,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {})).state, "applied");
}

const INTERRUPTED = "Relay was interrupted before a new save started. Answer again to check it.";

function assertInterruptedMessage(h: World) {
  const { lifecycle } = storedRun(h);
  assert.ok(lifecycle.state === "parked-write", `the run is ${lifecycle.state}`);
  assert.equal(lifecycle.message, `RUN_CRASH_BEFORE_SAVE: ${INTERRUPTED}`);
  assert.equal(waitingSave(h).message, lifecycle.message);
  const notices = h.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID);
  assert.equal(notices.filter(note => note.summary === INTERRUPTED).length, 1);
  assert.equal(notices.filter(note => note.title === "RUN_CRASH_WRITE_UNRESOLVED").length, 0);
}

const submissions = (h: World) => h.world.events.filter(event => event.startsWith("commit-click:")).length;

function storeAbsence(h: World) {
  const { recheck, writeIntentId, generation, currentAttemptId, version, idempotencyKeyDigest, bindingProofDigest, runId, runAttempt } = waitingSave(h);
  const run = storedRun(h), held = runClaim(run);
  assert.ok(recheck && held);
  const claim = { workerId: held.workerId, claimGeneration: held.claimGeneration };
  const resolvedAt = h.clock.now().toISOString();
  h.database.writes.settleResolvedParkedAbsence({ writeIntentId, generation, expectedIntentVersion: version, observedRunVersion: run.version, claim,
    settlement: { state: "operator-confirmed-absent", writeIntentId, generation, operator: LOCAL_OPERATOR_ACTOR_ID, confirmedAt: resolvedAt,
      evidence: absentProbeEvidence(resolvedAt).evidence },
    resolution: { commandId: recheck.commandId, auditId: recheck.auditId, expectedRunVersion: recheck.expectedRunVersion, writeIntentId,
      writeAttemptId: currentAttemptId, generation, bindingProofDigest, idempotencyKeyDigest, runId, runAttempt, decision: "absent", resolvedAt } });
}

async function endAfterProvedAbsence(at: typeof recoveries[number], beforeEnd = storeAbsence) {
  const h = await roundTrip();
  await h.park();
  delete h.world.commitThrows;
  const original = waitingSave(h);
  answer(h, "resolve-write-absent");
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  h.world.onPrepare = hook("the worker ends before the new save", () => {
    delete h.world.onPrepare;
    assert.equal(parkedIntent(h.database).generation, original.generation);
    beforeEnd(h);
    recover(h, at);
  }, "the worker process ended");
  await h.resume();
  assertReached();
  assert.equal(submissions(h), 0);
  assert.equal(h.database.authority.writeAttempts.listByIntent(original.writeIntentId).length, 1);
  return { h, original };
}

describe.each(recoveries)("a proved absence that never reached its new save, recovered at %s", at => {
  it("waits for an answer again", async () => {
    const { h, original } = await endAfterProvedAbsence(at);
    const run = storedRun(h), intent = waitingSave(h);
    assert.ok(run.lifecycle.state === "parked-write", `the run is ${run.lifecycle.state}`);
    assert.equal(run.lifecycle.writeIntentId, original.writeIntentId);
    assert.equal(run.lifecycle.intentGeneration, original.generation);
    assert.equal(intent.generation, original.generation);
    assert.equal(intent.currentAttemptId, original.currentAttemptId);
    assert.equal(intent.recheck, undefined);
    assert.deepEqual(h.database.authority.failures.listByRun(WRITE_FIXTURE_RUN_ID), []);
    assert.doesNotThrow(() => assertShutdownResourcesClosed(h.database.custody.readProfileResourceCustody()));
    const notices = () => h.database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID).filter(note => note.links.some(link => link.kind === "run"));
    assert.equal(notices().length, 1);
    recover(h, at);
    assert.equal(notices().length, 1);
    assert.deepEqual(storedRun(h), run);
    assert.deepEqual(waitingSave(h), intent);
  });

  it("offers the answers on the run page", async () => {
    const { h } = await endAfterProvedAbsence(at);
    const parks = h.database.authority.timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }).filter(event => event.payload.kind === "write-parked");
    assert.equal(parks.length, 2);
    const section = parkedSection(h);
    assert.equal(section.native?.eventId, parks[1]?.eventId);
    assert.deepEqual(section.decision?.options.map(option => option.id), ["saved", "not-saved", "mark-as-failed"]);
  });

  it("says that the new save never started", async () => {
    const { h } = await endAfterProvedAbsence(at);
    assertInterruptedMessage(h);
  });

  it("saves once after a second Not saved", async () => {
    const { h, original } = await endAfterProvedAbsence(at);
    answer(h, "resolve-write-absent");
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    const saved = parkedIntent(h.database);
    assert.equal(saved.status, "committed");
    assert.equal(saved.generation, original.generation + 1);
    assert.equal(submissions(h), 1);
  });

  it("takes Saved without saving again", async () => {
    const { h, original } = await endAfterProvedAbsence(at);
    answer(h, "recheck-write");
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T998877" } });
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    const saved = parkedIntent(h.database);
    assert.equal(saved.status, "committed");
    assert.equal(saved.generation, original.generation);
    assert.equal(submissions(h), 0);
  });

  it("ends as cancelled when a stop was already requested", async () => {
    const { h } = await endAfterProvedAbsence(at, world => {
      storeAbsence(world);
      assert.equal(world.database.authority.runs.requestCancellation({ runId: WRITE_FIXTURE_RUN_ID,
        expectedVersion: storedRun(world).version, now: world.clock.now().toISOString() }).state, "applied");
    });
    const { lifecycle } = storedRun(h);
    assert.ok(lifecycle.state === "terminal", `the run is ${lifecycle.state}`);
    assert.equal(lifecycle.outcome, "cancelled");
  });
});

describe.each(recoveries)("a crash between the look-up and the new save, recovered at %s", at => {
  it("leaves the save waiting, and a second Not saved saves once", async () => {
    const { h, original } = await endAfterProvedAbsence(at, world => { assert.ok(waitingSave(world).recheck); });
    const { lifecycle } = storedRun(h), intent = waitingSave(h);
    assert.ok(lifecycle.state === "parked-write", `the run is ${lifecycle.state}`);
    assert.equal(lifecycle.writeIntentId, original.writeIntentId);
    assert.equal(intent.generation, original.generation);
    assert.equal(intent.currentAttemptId, original.currentAttemptId);
    assert.equal(intent.recheck, undefined);
    assertInterruptedMessage(h);
    assert.deepEqual(parkedSection(h).decision?.options.map(option => option.id), ["saved", "not-saved", "mark-as-failed"]);
    answer(h, "resolve-write-absent");
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(submissions(h), 1);
  });

  it("keeps the save waiting when Stop came before the crash", async () => {
    const { h, original } = await endAfterProvedAbsence(at, world => {
      assert.equal(world.kernel.execute({ commandId: randomUUID(), requestedAt: world.clock.now().toISOString(), requestedBy: "local-operator",
        source: "dashboard", family: "run", type: "cancel",
        target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: storedRun(world).version } }).state, "applied");
    });
    assertInterruptedMessage(h);
    assert.equal(waitingSave(h).currentAttemptId, original.currentAttemptId);
    assert.deepEqual(parkedSection(h).decision?.options.map(option => option.id), ["saved", "not-saved", "mark-as-failed"]);
    answer(h, "resolve-write-absent");
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(submissions(h), 1);
  });

  it.each([["Saved", true], ["Check again", false]] as const)("asks to answer again after a crash during %s", async (_name, saved) => {
    const h = await roundTrip();
    await h.park();
    const original = waitingSave(h);
    const command = resolutionCommand("recheck-write", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: storedRun(h).version,
      writeIntentId: original.writeIntentId, intentGeneration: original.generation }, {});
    const { occurrenceKeyDigest } = command.payload;
    assert.equal(h.kernel.execute(saved ? command : { ...command, payload: { occurrenceKeyDigest } }).state, "applied");
    h.world.onProbe = hook("the worker ends during the look-up", () => {
      delete h.world.onProbe;
      recover(h, at);
    }, "the worker process ended");
    await h.resume();
    assertReached();
    assertInterruptedMessage(h);
    assert.equal(waitingSave(h).currentAttemptId, original.currentAttemptId);
    assert.equal(submissions(h), 0);
  });
});

describe("withdrawing a proved absence outside crash recovery", () => {
  function withdraw(h: World, lock: RuntimeLifetimeLock, generation?: number) {
    const intent = parkedIntent(h.database);
    h.database.authority.writeIntents.withdrawAbsence({ writeIntentId: intent.writeIntentId, generation: generation ?? intent.generation,
      expectedVersion: intent.version, code: "unknown", message: "synthetic withdrawal", now: h.clock.now().toISOString(),
      authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "synthetic withdrawal") }, lock);
  }

  async function saveAfterAbsence(h: World) {
    delete h.world.commitThrows;
    answer(h, "resolve-write-absent");
    h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(submissions(h), 1);
  }

  it("is refused without the held lifetime lock", async () => {
    const h = await roundTrip();
    await h.park();
    const closed = await RuntimeLifetimeLock.acquire(0);
    await closed.close();
    const states: string[] = [], errors: unknown[] = [];
    h.world.onPrepare = hook("the refused withdrawal", () => {
      assert.throws(() => h.database.withAuthorityTransaction(() => {
        storeAbsence(h);
        states.push(parkedIntent(h.database).status);
        for (const lock of [{} as never, closed]) {
          try { withdraw(h, lock); } catch (error) { errors.push(error); }
        }
        states.push(parkedIntent(h.database).status);
        throw new Error("undo the stored absence");
      }), /undo the stored absence/u);
    });
    await saveAfterAbsence(h);
    assert.deepEqual(states, ["retryable", "retryable"]);
    assert.equal(errors.length, 2);
    assert.match(String(errors[0]), /crash-recovery-lock-required/u);
  });

  it("is refused once a new fence exists", async () => {
    const h = await roundTrip();
    await h.park();
    const first = waitingSave(h).generation;
    const errors: unknown[] = [];
    h.world.onCommitClick = hook("the withdrawal after the fence", () => {
      for (const generation of [first, first + 1]) {
        try { withdraw(h, h.profile.lifetime, generation); } catch (error) { errors.push(error); }
      }
    });
    await saveAfterAbsence(h);
    assert.equal(errors.length, 2);
    assert.match(String(errors[1]), /withdraw-absence is refused \(not-retryable\)/u);
    assert.equal(parkedIntent(h.database).generation, first + 1);
  });
});
