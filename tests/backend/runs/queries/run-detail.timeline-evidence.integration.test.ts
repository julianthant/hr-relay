import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createRunDetailTestWorld } from "../../../support/helpers/backend/run-detail-world.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it } from "vitest";
import { LogIdentityRefusedError } from "../../../../src/backend/runs/commands/refusals.js";
import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { HASH_A } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { claimEventOf, instantOffsetOf, queuedEventOf, runRecordOf, taskEventsOf, traceOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { timelineEventDuration } from "../../../../src/models/dashboard/run-detail.js";
import { DAY } from "../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import {
  descriptorWith, descriptorNamed, CATEGORIES, detailOf, spanBase, ranFor, seedRun,
  checkpointOf, replayCheckpointOf, terminal, SEED, NODE, deps, executeOnce,
} from "./timeline-evidence-fixture.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
{
const {world, cleanup } = createRunDetailTestWorld(() => profileFixtures.create());

describe("the descriptor's declared timeline", () => {
afterEach(cleanup);
  it("derives ONE category per node when a descriptor declares nothing", async () => {
    const descriptor = descriptorWith();
    assert.deepEqual(descriptor.timeline, [
      { key: "first", label: "Read one", nodes: [{ id: "first", label: "Read one" }] },
      { key: "second", label: "Read two", nodes: [{ id: "second", label: "Read two" }] },
    ]);
    const w = await world();
    seedRun(w);
    ranFor(w, "first", 1_000);
    ranFor(w, "first", 2_000, { attempt: 2 });
    const { steps } = detailOf(w, descriptor.timeline).timeline;
    assert.deepEqual(steps?.map(step => [step.key, step.executions]), [["first", 2], ["second", undefined]]);
  });

  it("derives the default key for a node id that leads with a digit", () => {
    const digitLed = descriptorNamed("timeline-digit-fixture", "td", "2fa-prompt");
    assert.deepEqual(digitLed.timeline, [
      { key: "2fa-prompt", label: "Read one", nodes: [{ id: "2fa-prompt", label: "Read one" }] },
      { key: "second", label: "Read two", nodes: [{ id: "second", label: "Read two" }] },
    ]);
  });

  it("normalizes a declared category and carries each member's own label", () => {
    const declared = descriptorWith([
      { key: "everything", label: "Everything", nodes: ["first", "second"] },
    ]).timeline;
    assert.ok(Object.isFrozen(declared));
    assert.equal(Reflect.deleteProperty(declared, "0"), false);
    assert.deepEqual(declared, [{
      key: "everything",
      label: "Everything",
      nodes: [{ id: "first", label: "Read one" }, { id: "second", label: "Read two" }],
    }]);
  });

  it("REFUSES a declaration that leaves a node out, naming the node", () => {
    assert.throws(
      () => descriptorWith([{ key: "only-the-first", label: "Only the first", nodes: ["first"] }]),
      /does not cover: second/,
    );
  });

  it("REFUSES a node claimed by two categories", () => {
    assert.deepEqual(descriptorWith().timeline.flatMap(category => category.nodes.map(node => node.id)), ["first", "second"]);
    assert.throws(
      () => descriptorWith([
        { key: "a", label: "A", nodes: ["first", "second"] },
        { key: "b", label: "B", nodes: ["second"] },
      ]),
      /name node second twice/,
    );
  });

  it("REFUSES a category naming a node the graph does not declare", () => {
    assert.throws(
      () => descriptorWith([
        { key: "a", label: "A", nodes: ["first", "second"] },
        { key: "b", label: "B", nodes: ["ghost"] },
      ]),
      /names undeclared node ghost/,
    );
  });

  it("REFUSES two categories sharing one label, because the strip keys on it", () => {
    assert.throws(
      () => descriptorWith([
        { key: "one", label: "Same", nodes: ["first"] },
        { key: "two", label: "Same", nodes: ["second"] },
      ]),
      /timeline category labels must be unique/,
    );
  });

  it("REFUSES two categories sharing one key, naming the duplicate", () => {

    assert.throws(
      () => descriptorWith([
        { key: "same", label: "One", nodes: ["first"] },
        { key: "same", label: "Two", nodes: ["second"] },
      ]),
      /timeline category keys must be unique/,
    );
  });

  it("REFUSES a category key that is not kebab-case", () => {
    assert.throws(
      () => descriptorWith([{ key: "Not Kebab", label: "All", nodes: ["first", "second"] }]),
      /kebab-case/,
    );
  });

  it("REFUSES a category key that is a bare ordinal or a UUID", () => {
    assert.throws(
      () => descriptorWith([{ key: "3", label: "All", nodes: ["first", "second"] }]),
      /bare ordinal/,
    );
    assert.throws(
      () => descriptorWith([
        { key: "0f1e2d3c-4b5a-4968-8776-655443332211", label: "All", nodes: ["first", "second"] },
      ]),
      /must not be a UUID/,
    );
  });
});

describe("the served categorical steps", () => {
afterEach(cleanup);
  it("serves ONE step per category, not one per node", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "document", 6_000);
    ranFor(w, "plan", 2_000);

    const steps = detailOf(w, CATEGORIES).timeline.steps;
    assert.equal(steps?.length, 3);
    assert.deepEqual(steps?.map((step) => step.label), ["Kuali extraction", "Identity check", "Kronos timecard"]);
    assert.equal(detailOf(w, CATEGORIES).timeline.events.length, 2);
    assert.deepEqual(steps?.map(step => step.key), ["extraction", "identity", "timecard"]);
    assert.deepEqual(steps?.[0].members.map(member => [member.nodeId, member.categoryKey]), [
      ["document", "extraction"], ["plan", "extraction"],
    ]);
    assert.equal(steps?.[0].executions, undefined);
    for (const event of detailOf(w, CATEGORIES).timeline.events) {
      const native = event.native; assert.ok(native);
      const stored = w.timeline.page({ runId: native.runId }).find(row => row.eventId === native.eventId); assert.ok(stored);
      assert.equal(native.order, stored.cursor);
      assert.equal(event.categoryKey, "extraction");
    }
    ranFor(w, "comparison", 1_000);
    ranFor(w, "timecard", 2_000);
    ranFor(w, "timecard", 3_000, { attempt: 2 });
    const history = detailOf(w, CATEGORIES).timeline;
    assert.equal(history.steps?.length, 3);
    assert.equal(new Set(history.events.map(event => event.native?.eventId)).size, 5);
    ranFor(w, "document", 1_000, { attempt: 2 });
    assert.deepEqual(detailOf(w, CATEGORIES).timeline.steps?.map(step => [step.key, step.executions]), [
      ["extraction", 2], ["identity", undefined], ["timecard", 2],
    ]);
  });

  it("sums the measured member durations into the category's own number", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "document", 6_000);
    ranFor(w, "plan", 2_000);

    const extraction = detailOf(w, CATEGORIES).timeline.steps?.[0];
    assert.equal(extraction?.durationSec, 8);
    assert.equal(extraction?.state, "done");
    assert.deepEqual(extraction?.members, [
      { nodeId: "document", categoryKey: "extraction", label: "Separation Document", state: "done", durationSec: 6 },
      { nodeId: "plan", categoryKey: "extraction", label: "Separation Plan", state: "done", durationSec: 2 },
    ]);
  });

  it("folds a re-execution into ×N rather than drawing a second segment", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "timecard", 5_000, { attempt: 1 });
    ranFor(w, "timecard", 9_000, { attempt: 2 });

    const steps = detailOf(w, CATEGORIES).timeline.steps;
    const kronos = steps?.find((step) => step.label === "Kronos timecard");
    assert.equal(steps?.filter((step) => step.label === "Kronos timecard").length, 1);
    assert.equal(kronos?.executions, 2);
    assert.equal(kronos?.durationSec, 14);
  });

  it("carries no ×N marker when every member ran exactly once", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "timecard", 5_000);
    assert.equal(detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Kronos timecard")?.executions, undefined);
  });

  it("renders an open gate as its CATEGORY's state — a wait is a state of a step", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "comparison", 3_000);
    w.writer.emit({
      t: "gate.opened", ts: w.clock.now().toISOString(), workflow: "person-lookup",
      runId: uuidOf(1), attempt: 1, traceId: traceOf(1), spanPath: traceOf(1), gate: "identity-approval",
    });

    const identity = detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Identity check");
    assert.equal(identity?.state, "blocked");
    assert.deepEqual(identity?.members.map((member) => [member.label, member.state]), [
      ["Identity Comparison", "done"],
      ["Identity Approval", "blocked"],
    ]);
    assert.equal(identity?.members.at(-1)?.durationSec, undefined);
  });

  it("lets a FAILURE anywhere in a category be the category's fact", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "document", 1_000, { outcome: "done" });
    ranFor(w, "plan", 1_000, { outcome: "failed" });

    const extraction = detailOf(w, CATEGORIES).timeline.steps?.[0];
    assert.equal(extraction?.state, "failed");
    assert.deepEqual(extraction?.members.map((member) => member.state), ["done", "failed"]);
  });

  it("reports a category nothing has reached as pending, with no invented duration", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "document", 1_000);
    ranFor(w, "plan", 1_000);

    const kronos = detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Kronos timecard");
    assert.equal(kronos?.state, "pending");
    assert.equal(kronos?.durationSec, undefined);
  });

  it("serves NO steps when no registered descriptor can say what the graph's shape is", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "document", 1_000);

    const detail = detailOf(w);
    assert.equal(detail.timeline.steps, undefined);
    assert.equal(detail.timeline.events.length, 1);
  });
});

describe("a replayed node is not a node that never ran", () => {
afterEach(cleanup);
  it.each([
    { second: "replayed", expected: "done" },
    { second: "skipped", expected: "done" },
  ])("folds replayed reference checks with a $second check as $expected", async ({ second, expected }) => {
    const w = await world();
    seedRun(w, 1, true);
    const first = "reference-fields-start", later = "reference-fields-document";
    replayCheckpointOf(w, first);
    if (second === "replayed") replayCheckpointOf(w, later);
    else taskEventsOf(w, 1, later, "skipped");
    terminal(w, "done");

    const detail = detailOf(w, [...CATEGORIES, { key: "reference-check", label: "Reference spreadsheets",
      nodes: [{ id: first, label: "Check initial fields" }, { id: later, label: "Check document fields" }] }]);
    const members = detail.timeline.steps?.find(step => step.key === "extraction")?.members
      .filter(member => member.label === "Check reference spreadsheets");
    assert.deepEqual(members, [{ nodeId: first, additionalNodeIds: [later], categoryKey: "extraction",
      label: "Check reference spreadsheets", state: expected, ...(second === "skipped" ? { durationSec: 0 } : {}) }]);
  });

  it("renders a no-span node with an authenticated replay as REPLAYED", async () => {
    const w = await world();
    seedRun(w, 1, true);
    ranFor(w, "comparison", 3_000);
    replayCheckpointOf(w, "timecard");
    terminal(w, "done");

    const kronos = detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Kronos timecard");
    assert.equal(kronos?.state, "replayed");
    assert.equal(kronos?.members[0].durationSec, undefined);
    assert.equal(kronos?.durationSec, undefined);
    assert.deepEqual(kronos?.members, [{
      nodeId: "timecard", categoryKey: "timecard", label: "Timecard",
      state: "replayed",
      replayedFrom: { attempt: 1, claimGeneration: 2 },
    }]);
  });

  it("leaves a node with NEITHER span nor checkpoint exactly as it was", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "comparison", 3_000);
    terminal(w, "done");

    const kronos = detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Kronos timecard");
    assert.equal(kronos?.state, "pending");
    assert.equal(kronos?.members.at(0)?.replayedFrom, undefined);
  });

  it("leaves a node that EXECUTED exactly as it was, checkpoint or not", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "timecard", 5_000);
    checkpointOf(w, { nodeId: "timecard", runSeed: 2 });
    terminal(w, "done");

    const kronos = detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Kronos timecard");
    assert.equal(kronos?.state, "done");
    assert.equal(kronos?.durationSec, 5);
    assert.equal(kronos?.members.at(0)?.replayedFrom, undefined);
  });

  it("REFUSES the claim on a run that stopped elsewhere — a failed run never reached the node", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "comparison", 3_000, { outcome: "failed" });
    checkpointOf(w, { nodeId: "timecard", runSeed: 2 });
    terminal(w, "failed");
    assert.equal(detailOf(w, CATEGORIES).timeline.steps?.some(step => step.state === "replayed"), false);

    const kronos = detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Kronos timecard");
    assert.equal(kronos?.state, "pending");
  });

  it("REFUSES the claim on a checkpoint THIS run wrote — that is an execution, not a replay", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "comparison", 3_000);
    checkpointOf(w, { nodeId: "timecard", runSeed: 1 });
    terminal(w, "done");

    assert.equal(
      detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Kronos timecard")?.state,
      "pending",
    );
  });

  it("folds a category whose members MIXED replay and execution as done", async () => {
    const w = await world();
    seedRun(w, 1, true);
    ranFor(w, "plan", 2_000);
    replayCheckpointOf(w, "document");
    terminal(w, "done");

    const extraction = detailOf(w, CATEGORIES).timeline.steps?.[0];
    assert.equal(extraction?.state, "done");
    assert.deepEqual(extraction?.members.map((member) => member.state), ["replayed", "done"]);

    assert.equal(extraction?.durationSec, 2);
  });

  it("keeps a settled GATE reading `done`, because its own durable record says so", async () => {
    const w = await world();
    seedRun(w);
    ranFor(w, "comparison", 3_000);
    w.writer.emit({
      t: "gate.opened", ts: w.clock.now().toISOString(), workflow: "person-lookup",
      runId: uuidOf(1), attempt: 1, traceId: traceOf(1), spanPath: traceOf(1), gate: "identity-approval",
    });
    w.writer.emit({
      t: "gate.resolved", ts: w.clock.now().toISOString(), workflow: "person-lookup",
      runId: uuidOf(1), attempt: 1, traceId: traceOf(1), spanPath: traceOf(1), gate: "identity-approval",
      resolutionKey: "resolved", resultHash: HASH_A,
    });
    checkpointOf(w, { nodeId: "identity-approval", runSeed: 2 });
    terminal(w, "done");

    const identity = detailOf(w, CATEGORIES).timeline.steps?.find((step) => step.label === "Identity check");
    assert.equal(identity?.state, "done");
    assert.deepEqual(identity?.members.map((member) => member.state), ["done", "done"]);
    assert.ok(identity?.members.every(member => member.replayedFrom === undefined));
  });
});
}

{
const {world, cleanup } = createRunDetailTestWorld(() => profileFixtures.create());

async function poisonedWorld(): Promise<DashboardWorld> {
  const w = await world();
  queuedEventOf(w, { seed: SEED });
  claimEventOf(w, SEED);
  executeOnce(w, 4242, 4_000);
  executeOnce(w, 4243, 9_000);
  const endedAt = instantOffsetOf(0, 60_000);
  w.authority.put(RunRecordSchema.parse({ ...runRecordOf({ seed: SEED }),
    lifecycle: { state: "terminal", outcome: "done", endedAt }, version: 2, claimGeneration: 1, updatedAt: endedAt,
    completion: { schemaVersion: 1, kind: "done", expectedVersion: 1, claim: { workerId: "worker-1", claimGeneration: 1 }, authorizedAt: endedAt, resultDigest: "a".repeat(64) },
  }));
  return w;
}

describe("two executions sharing one span identity in a checkpoint without claim generation", () => {
afterEach(cleanup);
  it("parses a timeline with repeated execution identities", async () => {
    const w = await poisonedWorld();
    const detail = buildRunDetail(deps(w), uuidOf(SEED));
    assert.equal(detail.runId, uuidOf(SEED));
  });

  it("renders TWO executions, because that is what the stream records", async () => {
    const w = await poisonedWorld();
    const { events } = buildRunDetail(deps(w), uuidOf(SEED)).timeline;
    assert.equal(events.length, 2);
    assert.deepEqual(events.map((event) => event.label), [NODE, NODE]);
    assert.ok(events[0].native && events[1].native);
    assert.notEqual(events[0].native.eventId, events[1].native.eventId);
    w.projection.rebuildFromTimeline();
    assert.deepEqual(buildRunDetail(deps(w), uuidOf(SEED)).timeline.events.map(event => event.native), events.map(event => event.native));
    assert.deepEqual(
      events.map((event) => event.durationMs),
      [{ state: "present", ms: 4_000 }, { state: "present", ms: 9_000 }],
    );
  });

  it("indexes retained event IDs once and serves both attempts in native order", async () => {
    const w = await world();
    const runId = uuidOf(SEED);
    queuedEventOf(w, { seed: SEED, attempt: 2 });
    claimEventOf(w, SEED);
    executeOnce(w, 4242, 4_000);
    executeOnce(w, 4243, 9_000, 2);
    let queuedIdReads = 0;
    const read = (wrongAttemptFor?: string) => buildRunDetail({ ...deps(w), timeline: {
      ...w.timeline, page: request => w.timeline.page(request).map(record => {
        if (record.payload.kind !== "span") return record;
        const { event } = record.payload;
        if (event.t === "span.started" && "runId" in event && record.eventId === wrongAttemptFor) {
          return { ...record, payload: { ...record.payload, event: { ...event, attempt: 2 } } };
        }
        return event.t !== "run.queued" ? record : { ...record, get eventId() { queuedIdReads++; return record.eventId; } };
      }),
    }, descriptors: {
      resolve: () => ({ version: 1, contractFingerprint: HASH_A }),
    } }, runId);
    const { events } = read().timeline;
    assert.deepEqual(events.map(event => event.native?.attempt), [1, 2]);
    const [first, second] = events;
    assert.ok(first.native && second.native && first.native.order < second.native.order);
    assert.equal(queuedIdReads, 1);
    const { eventId } = first.native;
    assert.throws(() => read(eventId), LogIdentityRefusedError);
  });

  it("gives the two executions DISTINCT note ids", async () => {
    const w = await poisonedWorld();
    const ids = buildRunDetail(deps(w), uuidOf(SEED)).timeline.events.map((event) => event.noteId);
    assert.equal(new Set(ids).size, 2);
  });

  it("leaves the FIRST execution's id byte-identical — the ordinal is read forward", async () => {
    const single = await world();
    queuedEventOf(single, { seed: SEED });
    claimEventOf(single, SEED);
    executeOnce(single, 4242, 4_000);
    const before = buildRunDetail(deps(single), uuidOf(SEED)).timeline.events;
    const w = await poisonedWorld();
    const after = buildRunDetail(deps(w), uuidOf(SEED)).timeline.events;
    assert.equal(after[0]?.noteId, before[0]?.noteId);
    assert.notEqual(after[1]?.noteId, before[0]?.noteId);
  });
});
}

{
const {world, cleanup } = createRunDetailTestWorld(() => profileFixtures.create());

function detailOf(w: DashboardWorld, seed = 1) {
  return buildRunDetail(
    { runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot, projection: w.projection, authority: w.authority, descriptors: { resolve: () => undefined } },
    uuidOf(seed),
  );
}

describe("a timeline event's own measured duration", () => {
afterEach(cleanup);
  it("measures the SPAN, not the gap to the next event", async () => {
    const w = await world();
    seedRun(w);
    const ts = (): string => w.clock.now().toISOString();

    w.writer.emit({ ...spanBase(1, "ucpath-person"), t: "span.started", ts: ts(), name: "ucpath-person" });
    w.clock.advanceWall(2_000);
    w.writer.emit({ ...spanBase(1, "ucpath-person"), t: "span.ended", ts: ts(), outcome: "done" });
    w.clock.advanceWall(300_000);
    w.writer.emit({ ...spanBase(1, "cross-verify"), t: "span.started", ts: ts(), name: "cross-verify" });
    w.clock.advanceWall(3_000);
    w.writer.emit({ ...spanBase(1, "cross-verify"), t: "span.ended", ts: ts(), outcome: "done" });

    const events = detailOf(w).timeline.events;
    const first = events.find((event) => event.label === "ucpath-person");
    const second = events.find((event) => event.label === "cross-verify");
    assert.deepEqual(timelineEventDuration({ durationMs: first?.durationMs }), { state: "present", ms: 2_000 });
    assert.deepEqual(timelineEventDuration({ durationMs: second?.durationMs }), { state: "present", ms: 3_000 });
    assert.equal(events.some((event) => event.durationMs?.state === "present" && event.durationMs.ms === 302_000), false);
  });

  it("reports a step still in flight as absent, naming the missing end", async () => {
    const w = await world();
    seedRun(w);
    w.writer.emit({ ...spanBase(1, "ucpath-person"), t: "span.started", ts: w.clock.now().toISOString(), name: "ucpath-person" });
    w.clock.advanceWall(4_000);

    const event = detailOf(w).timeline.events.find((candidate) => candidate.label === "ucpath-person");
    const measured = timelineEventDuration({ durationMs: event?.durationMs });
    assert.equal(measured.state, "absent");
    assert.match(measured.state === "absent" ? measured.reason : "", /has not ended/);
  });

  it("reports a span whose START never reached the fold as absent, not as zero", async () => {
    const w = await world();
    seedRun(w);
    w.writer.emit({ ...spanBase(1, "cross-verify"), t: "span.ended", ts: w.clock.now().toISOString(), outcome: "done" });
    assert.equal(detailOf(w).timeline.events.length, 1);

    const event = detailOf(w).timeline.events.find((candidate) => candidate.label === "cross-verify");
    const measured = timelineEventDuration({ durationMs: event?.durationMs });
    assert.equal(measured.state, "absent");
    assert.match(measured.state === "absent" ? measured.reason : "", /no span\.started was folded/);
  });

  it("gives a zero-length step a real zero, which is not an absence", async () => {
    const w = await world();
    seedRun(w);
    const ts = w.clock.now().toISOString();
    w.writer.emit({ ...spanBase(1, "cross-verify"), t: "span.started", ts, name: "cross-verify" });
    w.writer.emit({ ...spanBase(1, "cross-verify"), t: "span.ended", ts, outcome: "done" });

    const event = detailOf(w).timeline.events.find((candidate) => candidate.label === "cross-verify");
    assert.deepEqual(timelineEventDuration({ durationMs: event?.durationMs }), { state: "present", ms: 0 });
    assert.equal(timelineEventDuration({}).state, "absent");
  });

  it("serves the leaf on EVERY event the live query builds", async () => {
    const w = await world();
    seedRun(w);
    const ts = (): string => w.clock.now().toISOString();
    w.writer.emit({ ...spanBase(1, "ucpath-person"), t: "span.started", ts: ts(), name: "ucpath-person" });
    w.clock.advanceWall(1_000);
    w.writer.emit({ ...spanBase(1, "ucpath-person"), t: "span.ended", ts: ts(), outcome: "done" });
    w.writer.emit({ ...spanBase(1, "cross-verify"), t: "span.started", ts: ts(), name: "cross-verify" });

    const events = detailOf(w).timeline.events;
    assert.equal(events.length > 0, true);
    assert.deepEqual(events.map(event => timelineEventDuration(event).state), ["present", "absent"]);
    for (const event of events) {
      assert.notEqual(event.durationMs, undefined, `${event.label} carries no duration leaf`);
    }
    assert.deepEqual(timelineEventDuration(events[1]), {
      state: "absent", reason: "this step has not ended; its span carries no end instant yet",
    });
  });

  it("refuses to put a gate's WAIT in the step column", async () => {
    const w = await world();
    seedRun(w);
    w.writer.emit({
      t: "gate.opened",
      ts: w.clock.now().toISOString(),
      workflow: "person-lookup",
      runId: uuidOf(1),
      attempt: 1,
      traceId: traceOf(1),
      spanPath: traceOf(1),
      gate: "identity-approval",
    });
    w.clock.advanceWall(600_000);

    const detail = buildRunDetail({ runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot, projection: w.projection,
      authority: w.authority, descriptors: { resolve: () => personLookupDescriptor } }, uuidOf(1));
    const event = detail.timeline.events.find((candidate) => candidate.label === "gate:identity-approval");
    assert.deepEqual(detailOf(w).timeline.events.map(entry => entry.label), ["Gate opened"]);
    const measured = timelineEventDuration({ durationMs: event?.durationMs });
    assert.equal(measured.state, "absent");
    assert.match(measured.state === "absent" ? measured.reason : "", /a gate is not a task span/);
  });
});

describe("the day the timeline is read from", () => {
afterEach(cleanup);
  it("still renders a full day's wire beside the durations", async () => {
    const w = await world();
    seedRun(w);
    assert.equal(w.projection.buildDashboardDayWire(DAY).queueSurfaces.length, 1);
  });
});
}
