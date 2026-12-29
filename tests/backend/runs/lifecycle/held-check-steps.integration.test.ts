import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import { coldPreflightRecheckPort, resumeSystemPausedRuns, RunLifecycleRefusedError } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { WORK_CONTROL_POLL_MS } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { WorkerLogChannelError } from "../../../../src/backend/storage/events/log-mutations.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_RUN_ID as runId } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor as descriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { operatorEdit, recoverInterruptedCheck, resumeCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
import {
  beforeHold, commitFinishDamage, interruptDamage, probeFinishDamage, unauditedCancellation,
} from "../../../support/helpers/backend/held-check-renewal.js";
import { refuseDamagedHistory } from "../../../support/helpers/backend/held-check-replays.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { reachedHooks } from "../../../support/helpers/backend/reached-hooks.js";
import { crashInput, startAfterCrash } from "../../../support/helpers/backend/startup-crash.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);
type World = Awaited<ReturnType<typeof roundTrip>>;
type Row = ReturnType<AuthorityRepositories["runStateFacts"]["list"]>[number];

function damageProbe(change: (row: Row, fact: Extract<Row["fact"], { kind: "step-started" }>) => Row[]) {
  return ({ runStateFacts }: AuthorityRepositories) => {
    const rows = runStateFacts.list(runId);
    const last = rows.pop();
    assert.ok(last?.fact.kind === "step-started" && last.fact.name === "probe");
    const changed = [...rows, ...change(last, last.fact)];
    return { runStateFacts: { ...runStateFacts, list: (id: string) => id === runId ? changed : runStateFacts.list(id) } };
  };
}

const damage = [
  damageProbe((row, fact) => [{ ...row, fact: { ...fact, name: "commit" } }]),
  damageProbe((row, fact) => [{ ...row, fact: { ...fact, attempt: PositiveIntSchema.parse(fact.attempt + 1) } }]),
  damageProbe((row, fact) => [{ ...row, fact: { ...fact, at: IsoInstantSchema.parse("2000-01-01T00:00:00.000Z") } }]),
  ...["/other/probe#2", "/commit#2", "/probe#1"].map(suffix => damageProbe((row, fact) =>
    [{ ...row, fact: { ...fact, execution: fact.execution.replace("/probe#2", suffix) } }])),
  damageProbe(row => [row, { ...row, cursor: PositiveIntSchema.parse(row.cursor + 1) }]),
  damageProbe((row, fact) => [row, { ...row, cursor: PositiveIntSchema.parse(row.cursor + 1), fact: {
    kind: "step-finished", attempt: fact.attempt, execution: fact.execution, at: fact.at, outcome: "done", notRunReason: null,
  } }, { ...row, cursor: PositiveIntSchema.parse(row.cursor + 2), fact: { ...fact, execution: fact.execution.replace("/probe#", "/commit#") } }]),
];

async function reopen(h: World, origin: "shutdown" | "operator") {
  const { profile, database, clock } = h;
  const activity = composeProfileActivity({ admission: profile.admission, database, clock, lifecycle: testRunService(database, clock),
    supervisor: { snapshot: () => [], stopAll: async () => [] } });
  activity.requestShutdown(profile.admission.profileBinding.profileId);
  await activity.awaitCancellation();
  const reopened = h.restart().database;
  const active = reopened.authority.runtimeConfig.get();
  assert.ok(active);
  const { settingsRevision, settingsFingerprint, configSnapshotId, configFingerprint } = active;
  reopened.authority.runtimeConfig.activate({ settingsRevision, settingsFingerprint, configSnapshotId, configFingerprint, activatedAt: clock.now().toISOString() });
  resumeSystemPausedRuns(reopened, testRunService(reopened, clock));
  assert.equal(reopened.authority.runs.get(runId)?.pause?.origin, origin);
  return reopened;
}

const losses = ["exit", "startup", "lost claim"] as const;

it.each(losses)("restores the next Check after %s interrupts a persisted probe", async loss => {
  await interruptedProbe(loss, false);
});

it.each(losses)("holds a pending operator Pause across %s and another Check until manual Resume", async loss => {
  await interruptedProbe(loss, true);
});

async function interruptedProbe(loss: typeof losses[number], pause: boolean) {
  const h = await roundTrip();
  const { database, clock, world } = h;
  const { runs, runStateFacts, writeAttempts } = database.authority;
  await h.park();
  const original = parkedIntent(database);
  assert.ok(original.status === "parked");
  const attempts = writeAttempts.listByIntent(original.writeIntentId);
  const check = () => {
    const run = runs.get(runId);
    assert.ok(run?.lifecycle.state === "parked-write");
    const request = resolutionCommand("recheck-write", { runId, expectedVersion: run.version,
      writeIntentId: original.writeIntentId, intentGeneration: original.generation }, {});
    assert.equal(h.kernel.execute({ ...request, payload: { occurrenceKeyDigest: request.payload.occurrenceKeyDigest } }).state, "applied");
    return run;
  };
  check();
  world.events.length = 0;
  clock.advanceWall(1000);
  const { hook, assertReached } = reachedHooks();
  let pauseId: string | undefined;
  world.onProbe = hook("interrupt the pending Check read", () => {
    const run = runs.get(runId);
    assert.ok(run?.lifecycle.state === "running");
    const { workerId, currentNodeId } = run.lifecycle;
    assert.equal(currentNodeId, run.envelope.startAt);
    assert.equal(run.claimGeneration, 2);
    const start = runStateFacts.list(runId).at(-1);
    assert.ok(start?.fact.kind === "step-started");
    assert.equal(start.fact.name, "probe");
    assert.equal(start.fact.execution, `${run.envelope.traceId}/${currentNodeId}/probe#2`);
    if (pause) {
      const pending = operatorEdit(h, "pause");
      assert.equal(pending.pause?.state, "requested");
      pauseId = pending.pause?.commandId;
      assert.ok(pauseId);
    }
    if (loss === "exit") reconcileExitedWorker({ ...crashInput(h), workerId });
    else if (loss === "startup") startAfterCrash(h);
    else {
      const claim = { workerId, claimGeneration: run.claimGeneration };
      const current = runs.get(runId);
      assert.ok(current);
      const result = testRunService(database, clock, descriptor).requeue({ commandId: randomUUID(), runId, expectedVersion: current.version, claim, cause: "recovery" });
      assert.ok(result.state === "recovery-required" && result.parked);
    }
    assert.deepEqual(runStateFacts.list(runId).at(-1), start);
  }, "worker exited");
  await h.resume();
  assertReached();
  const interrupted = parkedIntent(database);
  assert.ok(interrupted.status === "parked" && !interrupted.recheck);
  assert.equal(interrupted.currentAttemptId, original.currentAttemptId);
  const released = runs.get(runId);
  if (pause) {
    assert.equal(released?.pause?.state, "paused");
    assert.equal(released?.pause?.commandId, pauseId);
    assert.equal(released?.pause?.origin, "operator");
  }
  const parked = check();
  assert.deepEqual(runs.get(runId)?.pause, released?.pause);
  const reopened = await reopen(h, pause ? "operator" : "shutdown");
  const input = { ...h, database: reopened };
  const changes: Parameters<typeof refuseDamagedHistory>[3] = [...damage];
  if (pause) changes.push(...reopenedPauseDamage(input, released));
  const beforeRestore = refuseDamagedHistory(input, descriptor, runId, changes);
  recoverInterruptedCheck({ ...input, beforeRestore }, parked, descriptor, loss === "startup" ? "cold" : "held");
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(original.writeIntentId), attempts);
  assert.deepEqual(world.events, ["probe"]);
}

function reopenedPauseDamage({ database, clock }: World, released: RunRecord | undefined): Parameters<typeof refuseDamagedHistory>[3] {
  const held = database.authority.runs.get(runId);
  assert.ok(held?.pause?.state === "paused");
  assert.deepEqual(held.pause, released?.pause);
  const service = testRunService(database, clock, descriptor);
  assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([held], descriptor.id), false);
  assert.deepEqual(database.authority.runs.get(runId), held);
  const changed = { ...held, pause: { ...held.pause, origin: "shutdown" as const } };
  assert.equal(queuedCheckControl(database.authority, changed, descriptor), "held");
  return [
    ({ lifecycleJournal }) => ({ lifecycleJournal: { ...lifecycleJournal, findRunPause: () => undefined } }),
    ({ commands }) => ({ commands: { ...commands, listRunPauses: () => [] } }),
  ];
}

function answer(h: World, type: "recheck-write" | "resolve-write-absent") {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = run.lifecycle;
  const request = resolutionCommand(type, { runId, expectedVersion: run.version, writeIntentId, intentGeneration }, {});
  const { occurrenceKeyDigest } = request.payload;
  assert.equal(h.kernel.execute(type === "recheck-write" ? { ...request, payload: { occurrenceKeyDigest } } : request).state, "applied");
  return run;
}

function stopCheck({ kernel, database, clock }: World) {
  const run = database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "running");
  assert.equal(kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: clock.now().toISOString(), target: { runId, expectedVersion: run.version } }).state, "applied");
}

function signalPause({ scheduler, clock }: World) {
  const polls = scheduler.pending().filter(entry => entry.deadlineMonotonicMs <= clock.monotonicMs() + WORK_CONTROL_POLL_MS);
  assert.ok(polls.length > 0);
  for (const poll of polls) poll.fire();
}

function loseWorker(h: World, loss: "startup" | "lost claim") {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "running");
  if (loss === "startup") startAfterCrash(h);
  else {
    const claim = { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
    const result = testRunService(h.database, h.clock, descriptor).requeue({ commandId: randomUUID(), runId, expectedVersion: run.version, claim, cause: "recovery" });
    assert.ok(result.state === "recovery-required" && result.parked);
  }
  throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
}

async function restoreAfterResume(h: World, parked: ReturnType<typeof answer>, changes: Parameters<typeof refuseDamagedHistory>[3], recovery: "held" | "cold") {
  const { database, clock, world } = h;
  const { writeIntentId } = parkedIntent(database);
  const attempts = database.authority.writeAttempts.listByIntent(writeIntentId);
  const events = [...world.events];
  const paused = database.authority.runs.get(runId);
  assert.ok(paused?.lifecycle.state === "queued");
  if (paused.pause) assert.equal(paused.pause.state, "paused");
  else {
    const request = { commandId: randomUUID(), runId, expectedVersion: paused.version, origin: "shutdown" };
    assert.equal(testRunService(database, clock, descriptor).pause(request).state, "applied");
  }
  const reopened = h.restart().database;
  const held = reopened.authority.runs.get(runId);
  assert.ok(held?.pause?.state === "paused");
  assert.equal(coldPreflightRecheckPort(testRunService(reopened, clock, descriptor)).restoreColdPreflightRechecks([held], descriptor.id), false);
  assert.deepEqual(reopened.authority.runs.get(runId), held);
  const input = { ...h, database: reopened };
  const beforeRestore = refuseDamagedHistory(input, descriptor, runId, changes);
  recoverInterruptedCheck({ ...input, beforeRestore }, parked, descriptor, recovery);
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(writeIntentId), attempts);
  assert.deepEqual(world.events, events);
}

const recoveries = ["held", "cold"] as const;
const parks = ["unknown", "thrown", "aborted", "closing", "same time"] as const;

it.each(parks.flatMap(park => recoveries.map(recovery => ({ park, recovery }))))(
  "keeps Pause when the worker parks the Check ($park) until manual Resume through $recovery", async ({ park, recovery }) => {
    const h = await roundTrip();
    const { database, clock, world } = h;
    await h.park();
    answer(h, "recheck-write");
    world.events.length = 0;
    if (park !== "same time") clock.advanceWall(1000);
    world.probeResults.push({ state: "unknown", reason: "Synthetic inconclusive read", observedAt: clock.now().toISOString() });
    const { hook, assertReached } = reachedHooks();
    const pause = () => {
      operatorEdit(h, "pause");
      if (park === "aborted") signalPause(h);
    };
    if (park === "closing") await beforeHold(database, "probe", pause, () => h.resume());
    else {
      world.onProbe = hook("Pause during the Check", pause, park === "thrown" ? "Synthetic failed read" : undefined);
      await h.resume();
    }
    assertReached();
    const released = database.authority.runs.get(runId);
    assert.ok(released?.lifecycle.state === "parked-write" && released.pause);
    assert.equal(released.pause.state, park === "same time" ? "requested" : "paused");
    const parked = answer(h, "recheck-write");
    assert.equal(database.authority.runs.get(runId)?.pause?.commandId, released.pause.commandId);
    await restoreAfterResume(h, parked, [...probeFinishDamage(), ...interruptDamage()], recovery);
    assert.deepEqual(world.events, ["probe"]);
  });

it.each((["one", "replaced"] as const).flatMap(request => recoveries.map(recovery => ({ request, recovery }))))(
  "keeps Pause from the original save ($request request) through its answer and $recovery restoration", async ({ request, recovery }) => {
    const h = await roundTrip();
    const { database } = h;
    await beforeHold(database, "commit", () => {
      operatorEdit(h, "pause");
      if (request === "replaced") {
        operatorEdit(h, "resume");
        operatorEdit(h, "pause");
      }
    }, () => h.park());
    const released = database.authority.runs.get(runId);
    assert.ok(released?.lifecycle.state === "parked-write");
    assert.equal(released.pause?.state, "requested");
    const parked = answer(h, "recheck-write");
    const queued = database.authority.runs.get(runId);
    assert.equal(queued?.pause?.state, "paused");
    assert.equal(queued?.pause?.commandId, released.pause?.commandId);
    await restoreAfterResume(h, parked, interruptDamage(), recovery);
  });

const interruptions = ["failed", "Pause", "Stop", "Pause and Stop"] as const;
const departures = ["startup", "lost claim"] as const;

it.each(interruptions.flatMap(cause => departures.flatMap(loss => recoveries.map(recovery => ({ cause, loss, recovery })))))(
  "restores Not saved when $loss follows a $cause commit finish before the park through $recovery", async ({ cause, loss, recovery }) => {
    await unfinishedCommit(cause, () => loss, recovery);
  });

it.each((["Pause", "Stop", "Pause and Stop"] as const).flatMap(cause => recoveries.map(recovery => ({ cause, recovery }))))(
  "restores Not saved when $cause arrives between a failed commit finish and its release through $recovery", async ({ cause, recovery }) => {
    await unfinishedCommit("failed", h => {
      interrupt(h, cause);
      return undefined;
    }, recovery);
  });

it.each(recoveries)("keeps Pause when Stop settles the Check after its commit is cancelled through %s", async recovery => {
  await unfinishedCommit("Pause and Stop", () => undefined, recovery);
});

function interrupt(h: World, cause: typeof interruptions[number]) {
  if (cause.startsWith("Pause")) operatorEdit(h, "pause");
  if (cause.endsWith("Stop")) stopCheck(h);
}

async function unfinishedCommit(cause: typeof interruptions[number], release: (h: World) => typeof departures[number] | undefined, recovery: "held" | "cold") {
  const h = await roundTrip();
  const { database, clock, world } = h;
  await h.park();
  const original = answer(h, "resolve-write-absent");
  clock.advanceWall(1000);
  world.probeResults.push(absentProbeEvidence(clock.now().toISOString()));
  const clicks = () => world.events.filter(event => event.startsWith("commit-click:")).length;
  const before = clicks();
  let entered = false;
  const beforeFence = async () => {
    if (entered) return;
    entered = true;
    interrupt(h, cause);
    if (cause === "failed") throw new Error("Synthetic refusal before fence");
  };
  await beforeHold(database, "commit", () => {
    const loss = release(h);
    if (loss) loseWorker(h, loss);
  }, () => h.resume(undefined, undefined, beforeFence));
  const last = database.authority.runStateFacts.list(runId).at(-1)?.fact;
  assert.ok(last?.kind === "step-finished" && last.execution.endsWith("/commit#2"));
  assert.equal(last.outcome, cause === "failed" ? "failed" : "cancelled");
  const released = database.authority.runs.get(runId);
  assert.ok(released);
  const parked = released.lifecycle.state === "queued" ? original : answer(h, "resolve-write-absent");
  const queued = database.authority.runs.get(runId);
  assert.equal(queued?.pause?.commandId, released.pause?.commandId);
  assert.equal(queued?.cancelRequested, undefined);
  const changes = commitFinishDamage();
  if (queued?.pause) changes.push(...interruptDamage());
  if (cause === "Stop") changes.push(({ commands }) => ({ commands: { ...commands, get: id => {
    const source = commands.get(id);
    return source?.type === "cancel" ? undefined : source;
  } } }));
  await restoreAfterResume(h, parked, changes, recovery);
  assert.equal(clicks(), before);
}

it.each(recoveries)("keeps Pause and Stop that arrive while an inconclusive Not saved lookup closes through %s", async recovery => {
  const h = await roundTrip();
  const { database, clock, world } = h;
  await h.park();
  answer(h, "resolve-write-absent");
  world.events.length = 0;
  clock.advanceWall(1000);
  world.probeResults.push({ state: "unknown", reason: "Synthetic inconclusive read", observedAt: clock.now().toISOString() });
  await beforeHold(database, "probe", () => { interrupt(h, "Pause and Stop"); }, () => h.resume());
  const released = database.authority.runs.get(runId);
  assert.ok(released?.lifecycle.state === "parked-write" && released.cancelRequested);
  assert.equal(released.pause?.state, "paused");
  const parked = answer(h, "resolve-write-absent");
  await restoreAfterResume(h, parked, [...probeFinishDamage(), ...interruptDamage()], recovery);
  assert.deepEqual(world.events, ["probe"]);
});

it("refuses a cancelled commit without its earlier Pause and a commit cancelled before that Pause", async () => {
  const h = await roundTrip();
  const { database, clock, world } = h;
  await h.park();
  answer(h, "resolve-write-absent");
  clock.advanceWall(1000);
  world.probeResults.push(absentProbeEvidence(clock.now().toISOString()));
  const beforeFence = async () => {
    clock.advanceWall(1000);
    interrupt(h, "Pause");
  };
  await beforeHold(database, "commit", () => { loseWorker(h, "startup"); }, () => h.resume(undefined, undefined, beforeFence));
  answer(h, "resolve-write-absent");
  const repositories = h.restart().database.authority;
  const run = repositories.runs.get(runId);
  assert.ok(run?.pause?.state === "paused");
  assert.equal(queuedCheckControl(repositories, run, descriptor), "resume");
  const { runStateFacts, commands } = repositories;
  const requestedAt = Date.parse(run.pause.requestedAt);
  const early = runStateFacts.list(runId).map(row => row.fact.kind === "step-finished" && row.fact.execution.endsWith("/commit#2")
    || row.fact.kind === "step-started" && row.fact.execution.endsWith("/commit#2")
    ? { ...row, fact: { ...row.fact, at: IsoInstantSchema.parse(new Date(requestedAt - 1).toISOString()) } } : row);
  assert.equal(queuedCheckControl({ ...repositories, runStateFacts: { ...runStateFacts, list: () => early } }, run, descriptor), "held");
  assert.equal(queuedCheckControl({ ...repositories, commands: { ...commands, listRunPauses: () => [] } }, run, descriptor), "held");
});

const aborts = ["worker signal", "log channel", "signal and Pause", "signal and Stop"] as const;

it.each(aborts.flatMap(abort => (["exit", "startup"] as const).flatMap(loss => recoveries.map(recovery => ({ abort, loss, recovery })))))(
  "restores Not saved when $abort ends the worker before the fence and $loss recovers it through $recovery", async ({ abort, loss, recovery }) => {
    const h = await roundTrip();
    const { database, clock, world } = h;
    await h.park();
    const original = answer(h, "resolve-write-absent");
    clock.advanceWall(1000);
    world.probeResults.push(absentProbeEvidence(clock.now().toISOString()));
    const clicks = () => world.events.filter(event => event.startsWith("commit-click:")).length;
    const before = clicks();
    const worker = new AbortController();
    const failure = abort === "log channel" ? new WorkerLogChannelError(new Error("Synthetic channel loss")) : new Error("SIGTERM");
    const beforeFence = async () => {
      if (worker.signal.aborted) return;
      worker.abort(failure);
      if (abort === "signal and Pause") interrupt(h, "Pause");
      if (abort === "signal and Stop") interrupt(h, "Stop");
      if (abort === "log channel") throw failure;
    };
    const stopped = h.resume(undefined, undefined, beforeFence, worker.signal);
    const controlled = abort.startsWith("signal and");
    try {
      if (abort === "log channel") await assert.rejects(stopped, (error: unknown) => error === failure);
      else await stopped;
      const last = database.authority.runStateFacts.list(runId).at(-1)?.fact;
      assert.ok(last?.kind === "step-finished" && last.execution.endsWith("/commit#2"));
      assert.equal(last.outcome, controlled ? "cancelled" : "failed");
    } finally {
      const run = database.authority.runs.get(runId);
      if (run?.lifecycle.state === "running") {
        if (loss === "startup") startAfterCrash(h);
        else reconcileExitedWorker({ ...crashInput(h), workerId: run.lifecycle.workerId });
      } else assert.ok(controlled);
    }
    const released = database.authority.runs.get(runId);
    assert.ok(released);
    if (!controlled) {
      assert.equal(released.cancelRequested, undefined);
      assert.equal(released.pause, undefined);
    }
    const parked = released.lifecycle.state === "queued" ? original : answer(h, "resolve-write-absent");
    const changes = commitFinishDamage();
    changes.push(...(abort === "signal and Pause" ? interruptDamage() : controlled ? [] : [unauditedCancellation()]));
    await restoreAfterResume(h, parked, changes, recovery);
    assert.equal(clicks(), before);
  });

function restoreDevelopmentPause(path: string, run: RunRecord) {
  assert.ok(run.lifecycle.state === "queued" && run.pause?.state === "paused");
  const { pausedAt: _settled, ...pause } = run.pause;
  const row = runRecordColumns({ ...run, pause: { ...pause, state: "requested" } });
  const raw = new DatabaseSync(path);
  try {
    const update = raw.prepare("UPDATE runs SET pause_state=?, lifecycle_json=? WHERE id=? AND version=?");
    assert.equal(update.run(row.pause_state, row.lifecycle_json, run.envelope.runId, run.version).changes, 1);
  } finally { raw.close(); }
}

async function developmentQueue(answered: Parameters<typeof answer>[1]) {
  const h = await roundTrip();
  await beforeHold(h.database, "commit", () => { operatorEdit(h, "pause"); }, () => h.park());
  const parked = answer(h, answered);
  const queued = h.database.authority.runs.get(runId);
  assert.ok(queued);
  restoreDevelopmentPause(h.profile.path, queued);
  const { database, resume } = h.restart();
  const pending = database.authority.runs.get(runId);
  assert.ok(pending?.pause?.state === "requested" && pending.lifecycle.state === "queued");
  assert.equal(pending.pause.commandId, queued.pause?.commandId);
  return { h: { ...h, database, resume }, parked, pending };
}

it.each((["recheck-write", "resolve-write-absent"] as const).flatMap(answered => recoveries.map(recovery => ({ answered, recovery }))))(
  "lets the operator withdraw a Pause that development left requested after $answered through $recovery", async ({ answered, recovery }) => {
    const { h, parked, pending } = await developmentQueue(answered);
    const { database, clock, world } = h;
    const { writeIntentId } = parkedIntent(database);
    const attempts = database.authority.writeAttempts.listByIntent(writeIntentId);
    const events = [...world.events];
    const service = testRunService(database, clock, descriptor);
    assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([pending], descriptor.id), false);
    resumeSystemPausedRuns(database, service);
    await h.resume();
    assert.deepEqual(database.authority.runs.get(runId), pending);
    const input = { ...h, pause: "requested" as const };
    const beforeRestore = refuseDamagedHistory(input, descriptor, runId, interruptDamage());
    recoverInterruptedCheck({ ...input, beforeRestore }, parked, descriptor, recovery);
    assert.deepEqual(database.authority.writeAttempts.listByIntent(writeIntentId), attempts);
    assert.deepEqual(world.events, events);
  });

it("refuses a requested Pause that is forged, unrelated or already withdrawn", async () => {
  const { h, pending } = await developmentQueue("recheck-write");
  const { database, clock } = h;
  const repositories = database.authority;
  assert.ok(pending.pause?.state === "requested");
  const control = (run: typeof pending, ports: Partial<AuthorityRepositories> = {}) => queuedCheckControl({ ...repositories, ...ports }, run, descriptor);
  assert.equal(control(pending), "resume");
  assert.equal(control({ ...pending, pause: { ...pending.pause, commandId: randomUUID() } }), "held");
  assert.equal(control({ ...pending, pause: { ...pending.pause, origin: "shutdown" } }), "held");
  for (const damage of interruptDamage()) assert.equal(control(pending, damage(repositories)), "held");
  const { commandAudits } = repositories;
  assert.equal(control(pending, { commandAudits: { ...commandAudits, findByCommand: () => undefined } }), "held");
  const service = testRunService(database, clock, descriptor);
  assert.equal(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: pending.version - 1 }).state, "refused");
  const withdrawn = resumeCheck(database, clock, pending, descriptor);
  assert.equal(control({ ...withdrawn, pause: pending.pause }), "held");
  const paused = service.pause({ commandId: randomUUID(), runId, expectedVersion: withdrawn.version, origin: "shutdown" });
  assert.ok(paused.state === "applied" && paused.run.pause?.state === "paused");
  assert.equal(control(paused.run), "resume");
  const { pausedAt: _settled, ...later } = paused.run.pause;
  assert.equal(control({ ...paused.run, pause: { ...later, state: "requested" } }), "held");
});
