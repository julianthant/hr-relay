import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { histories, damagedRenewal, checkCommit, commitDamage } from "../../../support/helpers/backend/held-check-renewal.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { pauseAtPrerequisite, recoverInterruptedCheck, resumeCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import { refuseDamagedHistory, rejectCheckDamage, requireReplayProof } from "../../../support/helpers/backend/held-check-replays.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { WORK_CONTROL_POLL_MS } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { failSourceBoundReadCalls } from "../../../support/fixtures/source-bound-read-fixtures.js";
import { saveAfterReadFixture } from "../../../support/fixtures/write-prerequisite-fixtures.js";
import { phasedWriteFixture } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { startAfterCrash } from "../../../support/helpers/backend/startup-crash.js";
import { reachedHooks } from "../../../support/helpers/backend/reached-hooks.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, resolutionCommand } = createParkedWriteRoundTripTestWorld();
const { hook, assertReached } = reachedHooks();
afterEach(async () => {
  try {
    await cleanup();
  } finally {
    assertReached();
  }
});
const OTHER_EID = "10899999";
const READ_AGE_LIMIT_MS = 30_000;
const UNREAD = "Relay could not check the earlier results of this run, so nothing was saved again in the target system. Try again.";
const NOT_STARTED = "Relay found no saved record in the target system, but it could not start the new save. Nothing was saved again. Try again.";
const UNCONFIRMED = "Relay cannot confirm the earlier results of this run, so nothing was saved again. Finish this record in the target system, then choose Mark as failed.";
const STOPPED = "The run stopped before saving again. Answer again to check it.";
const INTERRUPTED = "RUN_CRASH_BEFORE_SAVE: Relay was interrupted before a new save started. Answer again to check it.";

function submitAbsence(observedAt = WRITE_FIXTURE_NOW) {
  const absent = absentProbeEvidence(observedAt);
  return { ...absent, evidence: { ...absent.evidence,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", `${WRITE_FIXTURE_EID}|fixture-submit`) } };
}

type Review = false | "bound" | "read" | "prepare-read";

async function secondSaveWorld(review: Review = false) {
  const eids = { draft: String(WRITE_FIXTURE_EID), submit: String(WRITE_FIXTURE_EID) };
  const { descriptor, commit } = review === "read" || review === "prepare-read"
    ? saveAfterReadFixture(() => eids.submit, review === "read" ? "commit" : "prepare")
    : phasedWriteFixture(review, () => eids.draft, () => eids.submit);
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const { runs, writeIntents } = h.database.authority;
  const clicks = () => h.world.events.filter(event => event.startsWith("commit-click:")).length;
  const probes = () => h.world.events.filter(event => event === "probe").length;
  if (review !== "bound") h.world.verifyResults.push({ state: "present", proof: h.world.commitOutput });
  h.world.afterCommitClickBeforeTaskSettlement = async () => {
    if (clicks() === 2 || review === "bound" && clicks() === 1) throw new Error("Synthetic lost submission");
  };
  const command = (type: string, target: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const run = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run);
    return h.kernel.execute({ commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator", source: "dashboard",
      type, target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, ...target }, ...extra });
  };
  const approve = () => {
    const gate = descriptorRuntimeNodes(descriptor).find(node => node.id === "approval");
    assert.ok(gate?.kind === "gate");
    assert.equal(command("resolve-gate", { gateId: "approval" }, { family: "gate",
      payload: { result: { schemaHash: deriveSchemaHash(gate.result, "output"), value: { approved: true } } } }).state, "applied");
  };
  const control = (type: "cancel" | "pause" | "resume") => assert.equal(command(type, {}, { family: "run" }).state, "applied");
  const stop = () => { control("cancel"); };
  const assertStopRefused = () => {
    const before = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.equal(command("cancel", {}, { family: "run" }).state, "rejected");
    assert.deepEqual(runs.get(WRITE_FIXTURE_RUN_ID), before);
  };
  const parked = () => {
    const run = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "parked-write", JSON.stringify(run?.lifecycle));
    const intent = writeIntents.get(run.lifecycle.writeIntentId);
    assert.ok(intent?.status === "parked");
    return { run, intent };
  };
  const answer = (type: "resolve-write-absent" | "recheck-write", saved = true) => {
    const { run, intent } = parked();
    const request = resolutionCommand(type, { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    const { occurrenceKeyDigest } = request.payload;
    assert.equal(h.kernel.execute(saved ? request : { ...request, payload: { occurrenceKeyDigest } }).state, "applied");
  };
  return { h, descriptor, eids, clicks, probes, approve, control, stop, assertStopRefused, parked,
    answerSaved: () => answer("recheck-write"), checkAgain: () => answer("recheck-write", false), answerNotSaved: () => answer("resolve-write-absent") };
}

async function parkedSecondSave(review: Exclude<Review, "bound"> = false) {
  const w = await secondSaveWorld(review);
  w.h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW), submitAbsence());
  w.h.enqueue();
  await w.h.resume();
  assert.equal(w.clicks(), 2);
  return { ...w, original: w.parked().intent, originalRun: w.parked().run };
}

type World = Awaited<ReturnType<typeof parkedSecondSave>>;

async function pausedAfterLookUp() {
  const w = await parkedSecondSave();
  w.answerNotSaved();
  w.h.world.probeResults.push(submitAbsence());
  w.h.world.onPrepare = hook("Pause before the new save", () => { w.control("pause"); });
  assert.equal((await w.h.resume()).outcomes[0]?.state, "abandoned");
  delete w.h.world.onPrepare;
  const waiting = w.h.database.authority.writeIntents.get(w.original.writeIntentId);
  assert.ok(waiting?.status === "parked" && waiting.recheck !== undefined, `the save is ${String(waiting?.status)}`);
  assert.equal(w.clicks(), 2);
  return w;
}

function signalStop({ scheduler, clock }: World["h"]) {
  const polls = scheduler.pending().filter(entry => entry.deadlineMonotonicMs <= clock.monotonicMs() + WORK_CONTROL_POLL_MS);
  assert.ok(polls.length > 0, "the worker must poll for Stop");
  for (const poll of polls) poll.fire();
}

function crashOnce(h: World["h"]) {
  const refusals: unknown[] = [];
  let count = 0;
  const crash = () => {
    if (count > 0 || h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state !== "running") return;
    count += 1;
    try { startAfterCrash(h); } catch (error) { refusals.push(error); }
  };
  return { refusals, count: () => count, crash };
}

describe("Not saved on a save behind an earlier save", () => {
  it("saves once more after the look-up finds the record absent", async () => {
    const { h, original, clicks, answerNotSaved } = await parkedSecondSave();
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(clicks(), 3);
    const settled = h.database.authority.writeIntents.get(original.writeIntentId);
    assert.ok(settled?.status === "committed" && settled.generation === 2);
    assert.equal(h.database.authority.writeAttempts.listByIntent(original.writeIntentId).length, 2);
  });

  it.each([
    { changed: "draft", what: "the earlier save no longer matches its recorded input" },
    { changed: "submit", what: "the save itself would now carry another input" },
  ] as const)("keeps the save waiting when $what", async ({ changed }) => {
    const { h, original, eids, clicks, probes, parked, answerNotSaved } = await parkedSecondSave();
    answerNotSaved();
    eids[changed] = OTHER_EID;
    const before = probes();
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    const held = parked().intent;
    assert.equal(held.message, UNCONFIRMED);
    assert.equal(held.recheck, undefined);
    assert.equal(held.currentAttemptId, original.currentAttemptId);
    assert.equal(probes(), before);
    assert.equal(clicks(), 2);
    eids[changed] = String(WRITE_FIXTURE_EID);
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(clicks(), 3);
  });

  it("reads an outdated earlier result again and saves once", async () => {
    const { h, original, clicks, answerNotSaved } = await parkedSecondSave("read");
    h.clock.advanceWall(READ_AGE_LIMIT_MS + 1);
    answerNotSaved();
    h.world.events.length = 0;
    h.world.probeResults.push(submitAbsence(h.clock.now().toISOString()));
    h.world.afterCommitClickBeforeTaskSettlement = async () => undefined;
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.deepEqual(h.world.events.slice(0, 2), ["read:absent", "probe"]);
    assert.equal(clicks(), 1);
    assert.equal(h.database.authority.writeIntents.get(original.writeIntentId)?.generation, 2);
  });

  it("asks to try again when an earlier result cannot be read, and saves once after it can", async () => {
    const { h, clicks, probes, parked, answerNotSaved } = await parkedSecondSave("read");
    h.clock.advanceWall(READ_AGE_LIMIT_MS + 1);
    failSourceBoundReadCalls(h.world, [2]);
    answerNotSaved();
    const before = probes();
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(parked().intent.message, UNREAD);
    assert.equal(probes(), before);
    assert.equal(clicks(), 2);
    answerNotSaved();
    h.world.probeResults.push(submitAbsence(h.clock.now().toISOString()));
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(clicks(), 3);
  });

  it("keeps the save waiting when a fresh read changes a field that the record key omits", async () => {
    const { h, eids, original, clicks, probes, parked, answerNotSaved } = await parkedSecondSave("read");
    h.clock.advanceWall(READ_AGE_LIMIT_MS + 1);
    eids.submit = OTHER_EID;
    answerNotSaved();
    const before = probes();
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    const held = parked().intent;
    assert.equal(held.message, UNCONFIRMED);
    assert.equal(held.idempotencyKeyDigest, original.idempotencyKeyDigest);
    assert.equal(probes(), before);
    assert.equal(clicks(), 2);
  });

  it("keeps the save waiting when a fresh read changes only the prepared input", async () => {
    const { h, eids, clicks, probes, parked, answerNotSaved } = await parkedSecondSave("prepare-read");
    h.clock.advanceWall(READ_AGE_LIMIT_MS + 1);
    eids.submit = OTHER_EID;
    answerNotSaved();
    const before = probes();
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(parked().intent.message, UNCONFIRMED);
    assert.equal(probes(), before);
    assert.equal(clicks(), 2);
  });

  it.each([
    { moment: "before the look-up", signalled: "seen by the run" },
    { moment: "during the look-up", signalled: "seen by the run" },
    { moment: "during the look-up", signalled: "signalled by the worker" },
    { moment: "between the look-up and the fresh save", signalled: "seen by the run" },
    { moment: "between the look-up and the fresh save", signalled: "signalled by the worker" },
    { moment: "as the last thing before the fresh save", signalled: "seen by the run" },
  ] as const)(
    "submits nothing when Stop arrives $moment, $signalled", async ({ moment, signalled }) => {
      const { h, original, eids, clicks, probes, stop, parked, answerNotSaved } = await parkedSecondSave();
      const { runs, writeAttempts, failures } = h.database.authority;
      const before = probes();
      let requested = false;
      const stopOnce = hook(`Stop ${moment}`, () => {
        if (requested || runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state !== "running") return;
        requested = true;
        stop();
        if (signalled === "signalled by the worker") signalStop(h);
      });
      answerNotSaved();
      h.world.probeResults.push(submitAbsence());
      if (moment === "before the look-up") Object.defineProperty(eids, "submit", { configurable: true, get: () => {
        stopOnce();
        return String(WRITE_FIXTURE_EID);
      } });
      if (moment === "during the look-up") h.world.onProbe = stopOnce;
      if (moment === "between the look-up and the fresh save") h.world.onPrepare = stopOnce;
      const report = await h.resume(undefined, undefined, moment === "as the last thing before the fresh save" ? async () => { stopOnce(); } : undefined);
      assert.equal(requested, true);
      assert.equal(report.outcomes[0]?.state, "parked-write");
      assert.equal(runs.get(WRITE_FIXTURE_RUN_ID)?.cancelRequested, true);
      const held = parked().intent;
      assert.equal(held.message, STOPPED);
      assert.equal(held.recheck, undefined);
      assert.equal(held.currentAttemptId, original.currentAttemptId);
      assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
      assert.deepEqual(failures.listByRun(WRITE_FIXTURE_RUN_ID), []);
      assert.equal(probes() - before, moment === "before the look-up" ? 0 : 1);
      assert.equal(clicks(), 2);
      delete h.world.onProbe;
      delete h.world.onPrepare;
      Object.defineProperty(eids, "submit", { configurable: true, writable: true, value: String(WRITE_FIXTURE_EID) });
      h.world.probeResults.length = 0;
      answerNotSaved();
      h.world.probeResults.push(submitAbsence());
      assert.equal((await h.resume()).outcomes[0]?.state, "done");
      assert.equal(clicks(), 3);
    });

  it("ends the run while the save waits unanswered and keeps the hold, intent, attempt and clicks", async () => {
    const { h, clicks, parked, stop } = await parkedSecondSave();
    const { intent } = parked();
    const attempt = h.database.authority.writeAttempts.get(intent.currentAttemptId);
    assert.ok(attempt);
    stop();
    const ended = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "cancelled");
    assert.deepEqual(h.database.authority.writeIntents.get(intent.writeIntentId), intent);
    assert.deepEqual(h.database.authority.writeAttempts.get(intent.currentAttemptId), attempt);
    assert.equal(clicks(), 2);
  });

  it("refuses Stop after Not saved while no worker holds the answered run", async () => {
    const { assertStopRefused, answerNotSaved, clicks } = await parkedSecondSave();
    answerNotSaved();
    assertStopRefused();
    assert.equal(clicks(), 2);
  });

  it.each(["Saved", "Check again"] as const)("refuses Stop while Relay acts on %s", async name => {
    const { h, clicks, parked, answerSaved, checkAgain, assertStopRefused } = await parkedSecondSave();
    if (name === "Saved") answerSaved();
    else checkAgain();
    h.world.onProbe = hook(`Stop during ${name}`, assertStopRefused);
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(parked().run.cancelRequested, undefined);
    assert.equal(clicks(), 2);
  });

  it.each([
    { problem: "the form cannot be filled", fail: () => undefined, end: "synthetic prepare failure" },
    { problem: "the look-up becomes too old", fail: (h: World["h"]) => { h.clock.advanceMonotonic(30_001); }, end: undefined },
  ])("keeps the save waiting when $problem after the look-up, and a second Not saved saves once", async ({ problem, fail, end }) => {
    const { h, original, clicks, parked, answerNotSaved } = await parkedSecondSave();
    const { writeAttempts, failures } = h.database.authority;
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    h.world.onPrepare = hook(problem, () => { fail(h); }, end);
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    const held = parked().intent;
    assert.equal(held.message, NOT_STARTED);
    assert.equal(held.recheck, undefined);
    assert.equal(held.currentAttemptId, original.currentAttemptId);
    assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
    assert.deepEqual(failures.listByRun(WRITE_FIXTURE_RUN_ID), []);
    assert.equal(clicks(), 2);
    delete h.world.onPrepare;
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 2);
    assert.equal(clicks(), 3);
  });

  it("looks again and saves once after a pause between the look-up and the fresh save", async () => {
    const { h, original, clicks, probes, control } = await pausedAfterLookUp();
    const before = probes();
    control("resume");
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(probes(), before + 1);
    assert.equal(h.database.authority.writeIntents.get(original.writeIntentId)?.generation, 2);
    assert.equal(clicks(), 3);
  });

  it("starts after a crash between the look-up and the fresh save, and a second Not saved saves once", async () => {
    const { h, original, clicks, parked, answerNotSaved } = await parkedSecondSave();
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    const starts = crashOnce(h);
    h.world.onPrepare = hook("the crash before the new save", starts.crash, "the worker process ended");
    await h.resume();
    assert.deepEqual(starts.refusals, []);
    assert.equal(starts.count(), 1);
    assert.equal(parked().intent.message, INTERRUPTED);
    assert.equal(parked().intent.currentAttemptId, original.currentAttemptId);
    assert.equal(clicks(), 2);
    delete h.world.onPrepare;
    answerNotSaved();
    h.world.probeResults.push(submitAbsence());
    assert.equal((await h.resume()).outcomes[0]?.state, "done");
    assert.equal(clicks(), 3);
  });

  it("refuses a changed record key after a pause, keeps one waiting save and starts after a crash", async () => {
    const { h, eids, original, clicks, probes, control, parked, answerNotSaved } = await pausedAfterLookUp();
    const { writeIntents, writeAttempts } = h.database.authority;
    const assertOneWaitingSave = () => {
      assert.equal(parked().intent.writeIntentId, original.writeIntentId);
      assert.deepEqual(writeIntents.listByRun(WRITE_FIXTURE_RUN_ID).map(intent => intent.status).sort(), ["committed", "parked"]);
      assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
      assert.equal(clicks(), 2);
    };
    const before = probes();
    eids.submit = OTHER_EID;
    control("resume");
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(parked().intent.message, UNCONFIRMED);
    assertOneWaitingSave();
    answerNotSaved();
    const starts = crashOnce(h);
    Object.defineProperty(eids, "submit", { get: () => {
      starts.crash();
      return OTHER_EID;
    } });
    await h.resume();
    assert.deepEqual(starts.refusals, []);
    assert.equal(starts.count(), 1);
    assert.equal(parked().intent.message, INTERRUPTED);
    assertOneWaitingSave();
    assert.equal(probes(), before);
  });

  it("keeps a save that depends on a branch waiting without a look-up", async () => {
    const { h, approve, clicks, probes, parked, answerSaved, answerNotSaved } = await secondSaveWorld("bound");
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.enqueue();
    await h.resume();
    answerSaved();
    h.world.probeResults.push({ state: "present", proof: h.world.commitOutput });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-gate");
    approve();
    h.world.probeResults.push(submitAbsence());
    await h.resume();
    assert.equal(clicks(), 2);
    parked();
    answerNotSaved();
    const before = probes();
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.equal(parked().intent.message, UNCONFIRMED);
    assert.equal(probes(), before);
    assert.equal(clicks(), 2);
  });
});

it("keeps the paused submit held without its exact draft replay and original checkpoint", async () => {
  const { h, descriptor, clicks } = await pausedAfterLookUp();
  const { database } = h.restart();
  requireReplayProof({ database, clock: h.clock }, descriptor, WRITE_FIXTURE_RUN_ID, "draft");
  assert.equal(clicks(), 2);
});

it.each([[true, "cold"], [false, "cold"], [true, "held"], [false, "held"]] as const)(
  "restores an expired read after draft with cancellation %s through %s", async (cancel, recovery) => {
    const { h, descriptor, parked, clicks, answerNotSaved } = await parkedSecondSave("read");
    const { run } = parked();
    h.clock.advanceWall(READ_AGE_LIMIT_MS + 1);
    answerNotSaved();
    const offset = h.world.events.length;
    h.world.onRead = hook("Pause during expired confirmation", () => {
      const current = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
      assert.ok(current?.lifecycle.state === "running" && current.lifecycle.currentNodeId === "confirmed");
      const result = h.kernel.execute({ commandId: randomUUID(), family: "run", type: "pause", source: "dashboard", requestedBy: "local-operator",
        requestedAt: h.clock.now().toISOString(), target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: current.version } });
      assert.equal(result.state, "applied");
      if (cancel) signalStop(h);
    });
    assert.deepEqual((await h.resume()).outcomes, [{ state: "abandoned", reason: "paused", runId: WRITE_FIXTURE_RUN_ID }]);
    const { database } = h.restart();
    const { runs, runStateFacts } = database.authority;
    const paused = runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(paused?.pause?.state === "paused");
    const facts = runStateFacts.list(WRITE_FIXTURE_RUN_ID);
    const last = facts.at(-1)?.fact;
    assert.ok(last?.kind === "step-finished" && last.outcome === (cancel ? "cancelled" : "done"));
    rejectCheckDamage({ database, clock: h.clock }, descriptor, WRITE_FIXTURE_RUN_ID, { runStateFacts: { ...runStateFacts, list: () => facts.slice(0, -1) } });
    h.clock.advanceWall(READ_AGE_LIMIT_MS + 1);
    recoverInterruptedCheck({ ...h, database }, run, descriptor, recovery);
    assert.deepEqual(h.world.events.slice(offset), ["read:absent"]);
    assert.equal(clicks(), 2);
  });

it.each(["cold", "held"] as const)("restores a continued settled draft without another walk replay through %s", async recovery => {
  const { h, descriptor, parked, clicks, answerNotSaved } = await parkedSecondSave("read");
  const { run } = parked();
  answerNotSaved();
  await pauseAtPrerequisite(h.kernel, h.clock, [], () => h.resume());
  const first = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(first?.pause?.state === "paused");
  const resumed = resumeCheck(h.database, h.clock, first, descriptor);
  assert.equal(resumed.envelope.continuation?.checkpoints.find(row => row.nodeId === "draft")?.claimGeneration, run.claimGeneration);
  const offset = h.world.events.length;
  await pauseAtPrerequisite(h.kernel, h.clock, ["draft"], () => h.resume());
  const { database } = h.restart();
  const { runs, writeIntents, timelineEvents } = database.authority;
  const paused = runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(paused?.pause?.state === "paused");
  assert.equal(timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID, limit: 1000 }).some(({ payload }) =>
    payload.kind === "checkpoint-replayed" && payload.claimGeneration === Number(paused.claimGeneration) && payload.checkpoint.nodeId === "draft"), false);
  rejectCheckDamage({ database, clock: h.clock }, descriptor, WRITE_FIXTURE_RUN_ID, { writeIntents: { ...writeIntents, getPublication: () => undefined } });
  recoverInterruptedCheck({ ...h, database }, run, descriptor, recovery);
  assert.deepEqual(h.world.events.slice(offset), []);
  assert.equal(clicks(), 2);
});

function interruptHistory(history: typeof histories[number], world: Awaited<ReturnType<typeof parkedSecondSave>>["h"]["world"],
  { crash, abort, stopCheck }: { crash: () => void; abort: () => void; stopCheck: () => void }) {
  if (history === "lost read") world.onRead = hook(history, crash, "worker exited");
  if (history === "aborted read") world.onRead = hook(history, abort);
  if (history === "lost prepare") world.onPrepare = hook(history, crash, "worker exited");
  if (history === "failed read") failSourceBoundReadCalls(world, [2]);
  if (history.endsWith("stopped lookup")) world.onProbe = hook(history, stopCheck);
  return async () => {
    if (history === "lost commit") crash();
    if (history === "stopped commit") stopCheck();
    if (history === "failed commit") throw new Error("Synthetic refusal before fence");
    if (history === "aborted commit") abort();
  };
}

function interruptionMessage(history: typeof histories[number]) {
  if (history === "failed read") return UNREAD;
  if (history === "failed commit") return NOT_STARTED;
  return history.startsWith("stopped") ? STOPPED : INTERRUPTED;
}

it.each(histories.flatMap(history => (["cold", "held"] as const).map(recovery => ({ history, recovery }))))(
  "restores a fresh Not saved through $recovery after $history", async ({ history, recovery }) => {
    const read = history.endsWith(" read");
    const worker = new AbortController();
    const abort = () => { worker.abort(new Error("Shared Chromium disconnected")); };
    const { h, descriptor, clicks, probes, original, parked, answerNotSaved } = await parkedSecondSave(read ? "read" : false);
    const runId = WRITE_FIXTURE_RUN_ID;
    const { database, clock, world } = h;
    const { writeIntentId, currentAttemptId } = original;
    const attempts = database.authority.writeAttempts.listByIntent(writeIntentId);
    const before = probes();
    const starts = crashOnce(h);
    const stop = randomUUID();
    if (read) clock.advanceWall(READ_AGE_LIMIT_MS + 1);
    else world.probeResults.push(submitAbsence());
    answerNotSaved();
    const stopCheck = () => {
      const current = database.authority.runs.get(runId);
      assert.ok(current?.lifecycle.state === "running");
      const result = h.kernel.execute({ commandId: stop, family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
        requestedAt: clock.now().toISOString(), target: { runId, expectedVersion: current.version } });
      assert.equal(result.state, "applied");
      assert.equal(database.authority.runs.get(runId)?.version, current.version + 1);
      if (history === "lost stopped lookup") starts.crash();
    };
    const beforeFence = interruptHistory(history, world, { crash: starts.crash, abort, stopCheck });
    await h.resume(undefined, undefined, history.endsWith("commit") ? beforeFence : undefined, worker.signal);
    if (history.startsWith("aborted")) starts.crash();
    assert.deepEqual(starts.refusals, []);
    assert.equal(starts.count(), history.startsWith("lost") || history.startsWith("aborted") ? 1 : 0);
    const { run, intent } = parked();
    assert.equal(intent.message, interruptionMessage(history));
    assert.equal(intent.currentAttemptId, currentAttemptId);
    assert.equal(intent.recheck, undefined);
    const damage = damagedRenewal(database.authority, { run, intent }, history, stop);
    answerNotSaved();
    const queued = database.authority.runs.get(runId);
    assert.ok(queued?.lifecycle.state === "queued");
    assert.equal(testRunService(database, clock, descriptor).pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
    const input = { ...h, database: h.restart().database };
    const beforeRestore = refuseDamagedHistory(input, descriptor, runId, damage);
    recoverInterruptedCheck({ ...input, beforeRestore }, run, descriptor, recovery);
    assert.deepEqual(input.database.authority.writeAttempts.listByIntent(writeIntentId), attempts);
    assert.equal(probes() - before, read ? 0 : 1);
    assert.equal(clicks(), 2);
  });

it.each(["held", "cold"] as const)("requires Resume after Pause during successful preparation through %s", async recovery => {
  const { h, descriptor, clicks, originalRun } = await pausedAfterLookUp();
  const { database } = h.restart();
  const runId = WRITE_FIXTURE_RUN_ID;
  checkCommit(database.authority.runStateFacts.list(runId), "cancelled");
  const input = { ...h, database };
  const beforeRestore = refuseDamagedHistory(input, descriptor, runId, commitDamage());
  recoverInterruptedCheck({ ...input, beforeRestore }, originalRun, descriptor, recovery);
  assert.equal(clicks(), 2);
});

it.each(["lost", "stopped"] as const)("restores Check when the worker is %s at confirmed entry before any attempt", async interruption => {
  const { h, parked, descriptor, answerNotSaved, clicks, stop } = await parkedSecondSave("read");
  const { database, clock, world } = h;
  const runId = WRITE_FIXTURE_RUN_ID;
  clock.advanceWall(READ_AGE_LIMIT_MS + 1);
  answerNotSaved();
  const offset = world.events.length;
  const starts = crashOnce(h);
  let entered = false;
  await h.resume(undefined, async () => {
    const current = database.authority.runs.get(runId);
    if (entered || current?.lifecycle.state !== "running" || current.lifecycle.currentNodeId !== "confirmed") return;
    entered = true;
    if (interruption === "lost") starts.crash();
    else stop();
  });
  assert.equal(entered, true);
  assert.deepEqual(starts.refusals, []);
  const { run, intent } = parked();
  assert.equal(intent.message, interruption === "lost" ? INTERRUPTED : STOPPED);
  assert.equal(database.authority.runStateFacts.list(runId).at(-1)?.fact.kind, "claimed");
  assert.deepEqual(world.events.slice(offset), []);
  answerNotSaved();
  const queued = database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  const service = testRunService(database, clock, descriptor);
  assert.equal(service.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  const input = { ...h, database: h.restart().database };
  const beforeRestore = refuseDamagedHistory(input, descriptor, runId, [
    ({ runCheckpoints }) => ({ runCheckpoints: { ...runCheckpoints, listByRunAttempt: (...args) =>
      runCheckpoints.listByRunAttempt(...args).map(row => row.nodeId === "confirmed" ? { ...row, claimGeneration: PositiveIntSchema.parse(run.claimGeneration) } : row) } }),
    ({ timelineEvents }) => ({ timelineEvents: { ...timelineEvents, page: request => timelineEvents.page(request).filter(({ payload }) =>
      payload.kind !== "checkpoint-replayed" || payload.claimGeneration !== Number(run.claimGeneration) || payload.checkpoint.nodeId !== "draft") } }),
  ]);
  recoverInterruptedCheck({ ...input, beforeRestore }, run, descriptor, interruption === "lost" ? "cold" : "held");
  assert.equal(clicks(), 2);
});
