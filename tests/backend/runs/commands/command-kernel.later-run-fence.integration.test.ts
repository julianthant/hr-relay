import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, it } from "vitest";
import { appliedRunIds, singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { launchHarness } from "../../../support/fixtures/run-launch-fixtures.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createCommandKernelTestWorld } from "../../../support/helpers/backend/command-kernel-harness.js";
import { heldStartReadiness } from "../../../support/helpers/held-start-readiness.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
const world = createCommandKernelTestWorld(profileFixtures.create);
const { createHarness, createPlan, startCommand, runCommand, rejectActiveDescriptor, parallelDescriptor } = world;
const disposers: (() => void | Promise<void>)[] = [];
type Kernel = Awaited<ReturnType<typeof createHarness>>;
type Launch = Awaited<ReturnType<typeof launchHarness>>;

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  for (const database of world.openDatabases.splice(0)) database.close();
  for (const profile of world.profiles.splice(0)) await profile.close();
  for (const root of world.roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function cancelled(harness: Kernel, runId: string) {
  const run = harness.database.authority.runs.get(runId);
  assert.ok(run);
  assert.equal(harness.kernel.execute(runCommand("cancel", runId, run.version)).state, "applied");
  assert.equal(harness.database.authority.runs.get(runId)?.lifecycle.state, "terminal");
}

function end(h: Launch, runId: string) {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run);
  const ended = h.kernel.execute({ commandId: h.ids.uuid(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "run", type: "cancel", target: { runId, expectedVersion: run.version } });
  assert.equal(ended.state, "applied");
}

async function undecidedStart() {
  const readiness = heldStartReadiness();
  const h = await launchHarness(undefined, undefined, undefined, { createPreflight: readiness.create });
  disposers.push(h.dispose);
  const command = h.command(h.proposal());
  const release = readiness.holdNext();
  const answer = h.kernel.executeStart(command);
  assert.equal((await h.client.startCommandResult(command.commandId)).state, "pending");
  h.clock.advanceWall(60_000);
  const edited = h.command(h.proposal());
  h.clock.advanceWall(60_000);
  return { h, release, answer, edited };
}

describe("a start whose item ran again after its plan", () => {
  it("is refused when it arrives after a newer start of the item already finished", async () => {
    const harness = await createHarness();
    const late = createPlan(harness, rejectActiveDescriptor, ["10800000"]);
    harness.clock.advanceWall(60_000);
    const newer = harness.kernel.execute(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800000"])));
    cancelled(harness, singleAppliedRunId(newer));

    const command = startCommand(late);
    const result = harness.kernel.execute(command);
    assert.ok(result.state === "rejected", JSON.stringify(result));
    assert.equal(result.code, "RUN_START_ITEM_RAN_AGAIN");
    assert.equal(harness.database.authority.runs.listByWorkflow(late.workflowId).length, 1);
    assert.equal(harness.database.authority.startPlans.get(late.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(harness.kernel.execute(command), result, "the same command answers the same refusal");
  });

  it("refuses a whole batch when one of its items ran again", async () => {
    const harness = await createHarness();
    const late = createPlan(harness, rejectActiveDescriptor, ["10800000", "10800001"]);
    harness.clock.advanceWall(60_000);
    cancelled(harness, singleAppliedRunId(harness.kernel.execute(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800001"])))));
    const result = harness.kernel.execute(startCommand(late));
    assert.ok(result.state === "rejected", JSON.stringify(result));
    assert.equal(result.code, "RUN_START_ITEM_RAN_AGAIN");
    assert.equal(harness.database.authority.runs.listByWorkflow(late.workflowId).length, 1);
  });

  it("starts the item again from a fresh plan, alone and in a batch", async () => {
    const harness = await createHarness();
    for (const eids of [["10800000"], ["10800000"], ["10800000", "10800001"], ["10800000", "10800001"]]) {
      harness.clock.advanceWall(60_000);
      const result = harness.kernel.execute(startCommand(createPlan(harness, rejectActiveDescriptor, eids)));
      assert.equal(result.state, "applied", JSON.stringify(result));
      const runIds = appliedRunIds(result);
      assert.equal(runIds.length, eids.length);
      for (const runId of runIds) cancelled(harness, runId);
    }
    assert.equal(harness.database.authority.runs.listByWorkflow(rejectActiveDescriptor.id).length, 6);
  });

  it("leaves a workflow that allows parallel runs alone", async () => {
    const harness = await createHarness();
    const late = createPlan(harness, parallelDescriptor, ["10800000"]);
    harness.clock.advanceWall(60_000);
    cancelled(harness, singleAppliedRunId(harness.kernel.execute(startCommand(createPlan(harness, parallelDescriptor, ["10800000"])))));
    assert.equal(harness.kernel.execute(startCommand(late)).state, "applied");
  });

  it("lets a Rerun of the finished run start, and refuses the plan made before it", async () => {
    const h = await launchHarness();
    disposers.push(h.dispose);
    const source = h.cancelledSource();
    h.clock.advanceWall(60_000);
    const late = h.proposal(source);
    h.clock.advanceWall(60_000);
    const rerun = h.start(h.proposal(source));
    assert.notEqual(rerun.envelope.runId, source.envelope.runId);
    end(h, rerun.envelope.runId);
    const refused = h.kernel.execute(h.command(late));
    assert.ok(refused.state === "rejected", JSON.stringify(refused));
    assert.equal(refused.code, "RUN_START_ITEM_RAN_AGAIN");
    assert.equal(h.queueRoots.length, 2);
  });
});

describe("an edited plan while an earlier start of the item is undecided", () => {
  it.each(["still runs", "already ended"] as const)("is refused after the earlier start got its run, which %s", async state => {
    const { h, release, answer, edited } = await undecidedStart();
    release();
    const runId = singleAppliedRunId(await answer);
    if (state === "already ended") end(h, runId);
    const refused = await h.kernel.executeStart(edited);
    assert.ok(refused.state === "rejected", JSON.stringify(refused));
    assert.equal(refused.code, state === "already ended" ? "RUN_START_ITEM_RAN_AGAIN" : "policy-refused");
    if (state === "still runs") assert.equal(refused.activeEntry, 1);
    assert.equal(h.queueRoots.length, 1);
  });

  it.each(["still runs", "already ended"] as const)("starts the only run, which %s when the earlier start is decided", async state => {
    const { h, release, answer, edited } = await undecidedStart();
    const runId = singleAppliedRunId(await h.kernel.executeStart(edited));
    if (state === "already ended") end(h, runId);
    release();
    const refused = await answer;
    assert.ok(refused.state === "rejected", JSON.stringify(refused));
    assert.equal(refused.code, state === "already ended" ? "RUN_START_ITEM_RAN_AGAIN" : "policy-refused");
    if (state === "still runs") assert.equal(refused.activeEntry, 1);
    assert.equal(h.queueRoots.length, 1);
  });
});
