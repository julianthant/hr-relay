import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import { coldPreflightRecheckPort, resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor as descriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { operatorEdit, recoverInterruptedCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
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
  if (pause) {
    const held = reopened.authority.runs.get(runId);
    assert.ok(held?.pause?.state === "paused");
    assert.deepEqual(held.pause, released?.pause);
    const service = testRunService(reopened, clock, descriptor);
    assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([held], descriptor.id), false);
    assert.deepEqual(reopened.authority.runs.get(runId), held);
    const changed = { ...held, pause: { ...held.pause, origin: "shutdown" as const } };
    assert.equal(queuedCheckControl(reopened.authority, changed, descriptor), "held");
    changes.push(({ lifecycleJournal }) => ({ lifecycleJournal: { ...lifecycleJournal, findRunPause: () => undefined } }));
    changes.push(({ commands }) => ({ commands: { ...commands, listRunPauses: () => [] } }));
  }
  const beforeRestore = refuseDamagedHistory(input, descriptor, runId, changes);
  recoverInterruptedCheck({ ...input, beforeRestore }, parked, descriptor, loss === "startup" ? "cold" : "held");
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(original.writeIntentId), attempts);
  assert.deepEqual(world.events, ["probe"]);
}
