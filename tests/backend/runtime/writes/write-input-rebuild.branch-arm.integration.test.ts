import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { rebuildCommitInput, WriteCommitInputRebuildError } from "../../../../src/backend/runtime/writes/write-resolution-binding.js";
import { timelineCheckpointReference, TimelineCheckpointReferenceSchema, type TimelineEventRecord } from "../../../../src/models/events/timeline.js";
import { FingerprintSchema, IsoInstantSchema, PositiveIntSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { StepOmissionsSchema } from "../../../../src/models/workflow/step-omission.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { branchWriteFixture } from "../../../support/fixtures/write-prerequisite-fixtures.js";
import { phasedWriteFixture, writeFixtureTransactionNode } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import type { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
const OTHER_EID = "10000002";
const EARLIER_RUN_ID = "cccccccc-8888-4000-8000-888800000000";
const receipt = { transactionId: "T123456", documentNumber: WRITE_FIXTURE_EID };
afterEach(cleanup);

function control(h: Awaited<ReturnType<typeof roundTrip>>, type: "pause" | "resume") {
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run);
  assert.equal(h.kernel.execute({ commandId: randomUUID(), requestedAt: WRITE_FIXTURE_NOW, requestedBy: "local-operator",
    source: "dashboard", family: "run", type, target: { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version } }).state, "applied");
}

type Route = { arm: "current" | "former"; onRead?: () => void };

async function finishEarlierFormerRun(h: Awaited<ReturnType<typeof roundTrip>>, route: Route) {
  route.arm = "former";
  h.enqueue(EARLIER_RUN_ID);
  h.world.probeResults.push({ state: "unknown", reason: "offline", observedAt: WRITE_FIXTURE_NOW });
  await h.resume();
  assert.equal(h.database.authority.runs.get(EARLIER_RUN_ID)?.lifecycle.state, "terminal");
  route.arm = "current";
  return 2;
}

async function pauseBeforeFormerArm(h: Awaited<ReturnType<typeof roundTrip>>, route: Route) {
  route.onRead = () => {
    delete route.onRead;
    control(h, "pause");
  };
  h.enqueue();
  await h.resume();
  assert.equal(h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.pause?.state, "paused");
  route.arm = "former";
  control(h, "resume");
}

async function branchWorld({ formerReads = true, changesAfterPause = false, omitRoute = false, earlierFormer = false } = {}) {
  const route: Route = { arm: "current" };
  const { commit, descriptor } = branchWriteFixture(() => route.arm,
    changesAfterPause ? { current: OTHER_EID, former: WRITE_FIXTURE_EID } : { current: WRITE_FIXTURE_EID, former: OTHER_EID },
    { formerReads, onRead: () => route.onRead?.() });
  const h = await roundTrip(descriptor, undefined, descriptor, commit);
  const failSave = async () => {
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.commitThrows = new Error("browser crashed mid-click");
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  };
  const attempt = earlierFormer ? await finishEarlierFormerRun(h, route) : 1;
  if (changesAfterPause) await pauseBeforeFormerArm(h, route);
  else h.enqueue(undefined, attempt, omitRoute ? StepOmissionsSchema.parse([{ step: "route", facts: {} }]) : undefined);
  await failSave();
  const intent = parkedIntent(h.database);
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "parked-write" && intent.status === "parked");
  const request = (type: "recheck-write" | "resolve-write-absent" = "recheck-write") => {
    const command = resolutionCommand(type, { runId: run.envelope.runId, expectedVersion: run.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    assert.equal(h.kernel.execute(command).state, "applied");
    h.world.events.length = 0;
  };
  return { h, route, descriptor, run, intent, request };
}

type BranchWorld = Awaited<ReturnType<typeof branchWorld>>;

function rebuild({ h, descriptor, run, intent }: BranchWorld, repositories: Partial<AuthorityDatabase["authority"]> = {}, originalAttempt = true) {
  return rebuildCommitInput({ ...h.database.authority, ...repositories }, descriptor, writeFixtureTransactionNode(descriptor),
    { run, intent, originalAttempt, arm: "operator-confirmed-saved" });
}

function refusedAs(category: WriteCommitInputRebuildError["failure"]["category"], detail: string) {
  return (error: unknown) => {
    assert.ok(error instanceof WriteCommitInputRebuildError);
    assert.deepEqual(error.failure, new WriteCommitInputRebuildError(category, detail).failure);
    return true;
  };
}

type Damage = (world: BranchWorld) => Partial<AuthorityDatabase["authority"]>;

type CheckpointPayload = Extract<TimelineEventRecord["payload"], { kind: "checkpoint-recorded" | "checkpoint-replayed" }>;
type EditHistory = (event: TimelineEventRecord, payload: CheckpointPayload, intent: BranchWorld["intent"]) => readonly TimelineEventRecord[];

function editedHistory(edit: EditHistory): Damage {
  return ({ h: { database: { authority: { timelineEvents } } }, intent }) => ({ timelineEvents: { ...timelineEvents,
    page: input => timelineEvents.page(input).flatMap(event =>
      event.payload.kind === "checkpoint-recorded" ? edit(event, event.payload, intent) : [event]) } });
}

function withSecondArm(world: BranchWorld) {
  const { h: { database: { authority: { runCheckpoints } } }, run: { envelope: { workflow, itemId, attempt } } } = world;
  const taken = runCheckpoints.listByAttempt(workflow, itemId, "current-read", attempt).at(-1);
  assert.ok(taken);
  const second = runCheckpoints.insert({ ...taken, nodeId: "former-read" });
  assert.equal(second.state, "inserted");
  const checkpoint = TimelineCheckpointReferenceSchema.parse(timelineCheckpointReference(second.record));
  return editedHistory((event, payload) => [event, { ...event, payload: { ...payload, checkpoint } }])(world);
}

const NO_ARM = "original-attempt-branch:route:0";
const UNPROVED_ARM = "original-attempt-branch-checkpoint:current-read";
const damages: readonly (readonly [string, string, Damage])[] = [
  ["no arm is recorded", NO_ARM, editedHistory(() => [])],
  ["two arms are recorded", "original-attempt-branch:route:2", withSecondArm],
  ["the arm was recorded by another run", NO_ARM, editedHistory((event, payload) =>
    [{ ...event, payload: { ...payload, runId: RunIdSchema.parse("cccccccc-9999-4000-8000-999900000000") } }])],
  ["the arm was recorded in another attempt", NO_ARM, editedHistory((event, payload) =>
    [{ ...event, payload: { ...payload, attempt: PositiveIntSchema.parse(payload.attempt + 1) } }])],
  ["the arm was recorded after the fence", NO_ARM, editedHistory((event, _payload, intent) =>
    [{ ...event, recordedAt: IsoInstantSchema.parse(new Date(Date.parse(intent.fencedAt) + 1).toISOString()) }])],
  ["the arm belongs to another contract", UNPROVED_ARM, ({ h: { database: { authority: { runCheckpoints } } } }) => ({ runCheckpoints: { ...runCheckpoints,
    get: key => {
      const record = runCheckpoints.get(key);
      return record && { ...record, contractFingerprint: FingerprintSchema.parse("f".repeat(64)) };
    } } })],
  ["the arm checkpoint is missing", UNPROVED_ARM, ({ h: { database: { authority: { runCheckpoints } } } }) =>
    ({ runCheckpoints: { ...runCheckpoints, get: () => undefined } })],
];

async function answerNotSavedBehindBranch(formerReads: boolean) {
  const { h, intent, request } = await branchWorld({ formerReads });
  request("resolve-write-absent");
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.deepEqual(h.world.events.filter(event => !event.startsWith("read:")), []);
  assert.equal(h.world.probeResults.length, 1);
  const held = parkedIntent(h.database);
  assert.ok(held.status === "parked" && held.recheck === undefined);
  assert.equal(held.currentAttemptId, intent.currentAttemptId);
  assert.equal(held.generation, intent.generation);
  return held.message;
}

describe("a write that depends on a branch step", () => {
  it("rebuilds the input from the recorded arm after the choice changes", async () => {
    const world = await branchWorld();
    world.route.arm = "former";
    assert.deepEqual(rebuild(world), { eid: WRITE_FIXTURE_EID });
  });

  it.each(damages)("refuses the rebuild when %s", async (_title, detail, damage) => {
    const world = await branchWorld();
    const repositories = damage(world);
    assert.throws(() => rebuild(world, repositories), refusedAs("missing-evidence", detail));
  });

  it("refuses a branch step without the original attempt", async () => {
    const world = await branchWorld();
    assert.throws(() => rebuild(world, {}, false), refusedAs("missing-evidence", "unsupported-dependency:branch:route"));
  });

  it("refuses a recorded arm when the other arm can run without a record", async () => {
    const world = await branchWorld({ formerReads: false });
    assert.throws(() => rebuild(world), refusedAs("missing-evidence", "original-attempt-branch-unproved:route"));
  });

  it("refuses an arm that an earlier claim left behind before the choice changed", async () => {
    const world = await branchWorld({ formerReads: false, changesAfterPause: true });
    const { h: { database: { authority: { runCheckpoints } } }, run: { envelope: { workflow, itemId, attempt } } } = world;
    assert.equal(runCheckpoints.listByAttempt(workflow, itemId, "current-read", attempt).length, 1);
    assert.throws(() => rebuild(world), refusedAs("missing-evidence", "original-attempt-branch-unproved:route"));
  });

  it("refuses a recorded arm when an earlier run left a result in the other arm", async () => {
    const world = await branchWorld({ earlierFormer: true });
    const { h: { database: { authority: { runCheckpoints } } }, run: { envelope: { workflow, itemId } } } = world;
    assert.equal(runCheckpoints.latest(workflow, itemId, "former-read")?.runId, EARLIER_RUN_ID);
    assert.throws(() => rebuild(world), refusedAs("missing-evidence", "original-attempt-branch-unproved:route"));
  });

  it("gives an order-only omitted branch no value", async () => {
    const world = await branchWorld({ omitRoute: true });
    assert.deepEqual(rebuild(world), { eid: WRITE_FIXTURE_EID });
  });

  it("keeps Not saved behind a branch parked without a check or a submit", async () => {
    await answerNotSavedBehindBranch(false);
  });

  it("keeps Not saved behind a branch parked when a step in the other arm has no stored result", async () => {
    assert.equal(await answerNotSavedBehindBranch(true),
      "Relay cannot confirm the earlier results of this run, so nothing was saved again. Finish this record in the target system, then choose Mark as failed.");
  });

  it("settles Saved from the recorded arm and submits nothing again", async () => {
    const { h, request } = await branchWorld();
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });
    const resumed = (await h.resume()).outcomes[0];
    const settled = parkedIntent(h.database);
    assert.equal(resumed?.state, "done", settled.status === "parked" ? settled.message : "Expected the run to finish.");
    assert.equal(settled.status, "committed");
    assert.deepEqual(h.world.events, ["probe"]);
  });

  it("parks Saved without a check when the branch now chooses the other arm", async () => {
    const { h, route, intent, request } = await branchWorld();
    route.arm = "former";
    request();
    h.world.probeResults.push({ state: "present", proof: receipt });
    assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
    assert.deepEqual(h.world.events.filter(event => !event.startsWith("read:")), []);
    assert.equal(h.world.probeResults.length, 1);
    const held = parkedIntent(h.database);
    assert.ok(held.status === "parked" && held.recheck === undefined);
    assert.equal(held.currentAttemptId, intent.currentAttemptId);
    assert.equal(held.generation, intent.generation);
  });

  it("takes the fenced save as proof of its own arm only for the same input and node", async () => {
    let eid = String(WRITE_FIXTURE_EID);
    const { descriptor, commit } = phasedWriteFixture(true, () => eid);
    const h = await roundTrip(descriptor, undefined, descriptor, commit);
    h.world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("lost draft"); };
    await h.park(false);
    const { authority } = h.database;
    const run = authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "parked-write");
    const intent = authority.writeIntents.get(run.lifecycle.writeIntentId);
    assert.ok(intent?.status === "parked");
    const rebuildDraft = (original = intent) =>
      rebuildCommitInput(authority, descriptor, writeFixtureTransactionNode(descriptor), { run, intent: original, originalAttempt: true, arm: "operator-confirmed-saved" });
    assert.deepEqual(rebuildDraft(), { eid: WRITE_FIXTURE_EID });
    const bindingProof = { ...intent.bindingProof, afterPrepareSpanPath: `${run.envelope.traceId}/other/prepare` };
    assert.throws(() => rebuildDraft({ ...intent, bindingProof }), refusedAs("missing-evidence", "original-attempt-branch:select:0"));
    eid = OTHER_EID;
    assert.throws(() => rebuildDraft(), refusedAs("key-drift", "permanent-key-binding-moved"));
  });
});
