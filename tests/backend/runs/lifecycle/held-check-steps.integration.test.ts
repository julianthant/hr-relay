import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";
import { resumeSystemPausedRuns } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { reconcileExitedWorker } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { IsoInstantSchema, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor as descriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { recoverInterruptedCheck } from "../../../support/helpers/backend/held-check-interrupts.js";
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

async function reopen(h: World) {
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
  assert.equal(reopened.authority.runs.get(runId)?.pause?.origin, "shutdown");
  return reopened;
}

it.each(["exit", "startup", "lost claim"] as const)("restores the next Check after %s interrupts a persisted probe", async loss => {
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
    if (loss === "exit") reconcileExitedWorker({ ...crashInput(h), workerId });
    else if (loss === "startup") startAfterCrash(h);
    else {
      const claim = { workerId, claimGeneration: run.claimGeneration };
      const result = testRunService(database, clock, descriptor).requeue({ commandId: randomUUID(), runId, expectedVersion: run.version, claim, cause: "recovery" });
      assert.ok(result.state === "recovery-required" && result.parked);
    }
    assert.deepEqual(runStateFacts.list(runId).at(-1), start);
  }, "worker exited");
  await h.resume();
  assertReached();
  const interrupted = parkedIntent(database);
  assert.ok(interrupted.status === "parked" && !interrupted.recheck);
  assert.equal(interrupted.currentAttemptId, original.currentAttemptId);
  const parked = check();
  const reopened = await reopen(h);
  const input = { ...h, database: reopened };
  const beforeRestore = refuseDamagedHistory(input, descriptor, runId, damage);
  recoverInterruptedCheck({ ...input, beforeRestore }, parked, descriptor, loss === "startup" ? "cold" : "held");
  assert.deepEqual(reopened.authority.writeAttempts.listByIntent(original.writeIntentId), attempts);
  assert.deepEqual(world.events, ["probe"]);
});
