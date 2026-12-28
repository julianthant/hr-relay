import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NotePageSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-log-projection.js";
import { AT, detail, nativeOf, OTHER, page, RUN } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

type State = "pending" | "done" | "skipped" | "failed" | "cancelled" | "active" | "blocked";
type Member = readonly [nodeId: string, state: State, durationSec?: number, additionalNodeIds?: readonly string[]];
type Recorded = readonly [span: string, state: State, attempt?: number, unplaced?: true];
type Stage = readonly [key: string, state: State, members: readonly Member[]];
type Preview = Readonly<{ id: string; state: "exercised" | "unavailable" | "skipped"; detail: string; submitNotClicked?: true }>;
type Ending = Readonly<{ status: string; outcome: unknown }>;

const ended = (result: string, rehearsal?: true) => ({ state: "terminal", result, completedAt: AT, ...(rehearsal && { rehearsal }) });
const dryRun: Ending = { status: "done", outcome: ended("partial", true) };
const liveRun: Ending = { status: "done", outcome: ended("done-with-warnings") };
const open = (status: string): Ending => ({ status, outcome: { state: "absent", reason: `run is ${status}` } });
const childPreview = { state: "exercised", detail: "Previewed child changes without saving." } as const;
const alreadyInUcpath = { state: "exercised", detail: "Already in UCPath; the form was not staged." } as const;
const needsLiveRun = { state: "unavailable", detail: "Needs a result from a live run" } as const;

const served = (preview: readonly Preview[], coverage: "full" | "partial" = "full") =>
  ({ state: "available", coverage, stages: preview.map(stage => ({ label: stage.id, ...stage })) });
const unreadable = { state: "unavailable", reason: "preview-result-unreadable" };

function project({ status, outcome }: Ending, stages: readonly Stage[], logs: Readonly<{ dryRunPreview?: unknown; loggedNode?: string; history?: readonly Recorded[] }> = {}) {
  const base = detail();
  const { loggedNode, dryRunPreview, history } = logs;
  const steps = stages.map(([key, state, members]) => ({ key, label: key, state,
    ...(members.some(([, , seconds]) => seconds !== undefined) && { durationSec: members.reduce((sum, [, , seconds = 0]) => sum + seconds, 0) }),
    members: members.map(([nodeId, memberState, durationSec, additionalNodeIds]) => ({ nodeId, categoryKey: key, label: nodeId, state: memberState,
      ...(durationSec !== undefined && { durationSec }), ...(additionalNodeIds !== undefined && { additionalNodeIds }) })) }));
  const keyOf = (nodeId: string) => stages.find(([, , members]) => members.some(([id, , , more = []]) => id === nodeId || more.includes(nodeId)))?.[0];
  const recorded = history?.map(([span, state, attempt = 1, unplaced]) => ({ nodeId: span.split(/[#/]/u)[0], state, attempt,
    spanPath: unplaced ? undefined : `${base.header.traceId}/${span}` }));
  const unrepeated = stages.flatMap(([, , members]) => members.flatMap(([nodeId, state]) => state === "pending" ? [] : [{ nodeId, state, attempt: 1, spanPath: "first/span" }]));
  const attempt = Math.max(base.header.attempt, ...(recorded ?? []).map(event => event.attempt));
  const events = (recorded ?? unrepeated)
    .map(({ nodeId, state, ...identity }, index) => {
      const key = keyOf(nodeId), native = { ...nativeOf(RUN, index + 10, nodeId), ...identity };
      return { native, categoryKey: key, noteId: native.eventId, sequence: index, at: AT, label: nodeId, state,
        notRun: state === "skipped" ? { state: "present", reason: "condition-false" } : { state: "absent", reason: "ran" } };
    });
  const shownDetail = RunDetailWireSchema.parse({ ...base, header: { ...base.header, status, attempt }, outcome, timeline: { steps, events } });
  const native = nativeOf(RUN, 90, loggedNode);
  const note = { native, noteId: OTHER, runId: RUN, sequence: 0, at: AT, level: "warning", message: "Recorded on this step" };
  const rows = loggedNode === undefined ? [] : [{ kind: "note", native, logId: OTHER, sequence: 0, note }];
  const shown = NotePageSchema.parse({ ...page(), rows, notes: rows.map(row => row.note),
    ...(dryRunPreview !== undefined && { dryRunPreview }) });
  return projectRunLogs({ detail: shownDetail, logs: shown, sections: [], unavailableEvidence: [] }, { artifactUrl: id => id }).timeline;
}

const labels = (timeline: ReturnType<typeof project>) => timeline.map(stage => [stage.statusLabel, stage.substeps.map(step => step.statusLabel)]);
const partStage: Stage = ["write", "pending", [["plan", "done", 3], ["save", "pending"]]];
const unrunStage: Stage = ["file", "pending", [["other-path", "skipped", 0], ["file-it", "pending"]]];
const provenUnrun = { dryRunPreview: served([{ id: "save", ...needsLiveRun }, { id: "file-it", ...needsLiveRun }]) };

describe("the timeline of a finished dry run", () => {
  it("says Not run for steps the result proves did not run and Partly run beside recorded work", () => {
    const timeline = project(dryRun, [["read", "done", [["read-it", "done", 2]]], partStage, unrunStage], provenUnrun);
    assert.deepEqual(labels(timeline), [[undefined, [undefined]], ["Partly run", [undefined, "Not run"]], ["Not run", [undefined, "Not run"]]]);
    assert.deepEqual(timeline.map(stage => stage.state), ["completed", "pending", "pending"]);
  });

  it("keeps the time of a partly run step and shows none for a step that never ran", () => {
    const [part, unrun] = project(dryRun, [partStage, unrunStage], provenUnrun);
    assert.equal(part.durationLabel, "3s");
    assert.ok(part.time !== undefined);
    assert.equal(unrun.durationLabel, undefined);
    assert.equal(unrun.time, undefined);
    assert.ok(unrun.stepId !== undefined, "the recorded skip stays one click away");
  });

  it.each([
    { name: "a previewed child run", preview: childPreview, label: "Previewed" },
    { name: "a prepared publication", preview: { state: "exercised", detail: "Prepared and checked without saving. Historical partial preview; later stages were not recorded." }, label: "Previewed" },
    { name: "a filled form", preview: { state: "exercised", detail: "Filled, verified and captured without submitting", submitNotClicked: true }, label: "Previewed" },
    { name: "a save UCPath already holds", preview: alreadyInUcpath, label: "Already present" },
    { name: "a document OnBase already holds", preview: { state: "exercised", detail: "Already filed in OnBase; the import was not staged." }, label: "Already present" },
    { name: "another save already completed", preview: { state: "exercised", detail: "Existing completion observed; the form was not staged. Historical partial preview; later stages were not recorded." }, label: "Already present" },
    { name: "a step that needs a live result", preview: needsLiveRun, label: "Not run" },
    { name: "a skipped step", preview: { state: "skipped", detail: "Not needed for this run" }, label: "Not run" },
    { name: "a completed step without a record", preview: { state: "exercised", detail: "Completed from recorded workflow evidence." }, label: "Not recorded" },
    { name: "an unreadable save preview", preview: { state: "unavailable", detail: "Save preview unavailable" }, label: "Not recorded" },
  ] as const)("reads $name as $label", ({ preview, label }) => {
    const timeline = project(dryRun, [["save", "pending", [["save-it", "pending"]]]], { dryRunPreview: served([{ id: "save-it", ...preview }]) });
    assert.deepEqual(labels(timeline), [[label, [label]]]);
  });

  it.each([
    { beside: "finished work", members: [["plan", "done", 3], ["save", "pending"]], label: "Already present" },
    { beside: "a previewed child run", members: [["children-run", "pending"], ["save", "pending"]], label: "Previewed" },
    { beside: "a step that needs a live result", members: [["save", "pending"], ["receipt", "pending"]], label: "Partly run" },
    { beside: "a step the result does not list", members: [["save", "pending"], ["unlisted", "pending"]], label: "Partly recorded" },
  ] as const)("reads an earlier save beside $beside as $label", ({ members, label }) => {
    const [stage] = project(dryRun, [["write", "pending", members]],
      { dryRunPreview: served([{ id: "children-run", ...childPreview }, { id: "save", ...alreadyInUcpath }, { id: "receipt", ...needsLiveRun }]) });
    assert.equal(stage.statusLabel, label);
    assert.equal(stage.substeps.find(step => step.id === "save")?.statusLabel, "Already present");
  });

  it("separates a stage that was only previewed from one that also needed a live result", () => {
    const timeline = project(dryRun, [
      ["children", "pending", [["approve", "done", 1], ["children-run", "pending"]]],
      ["publish", "pending", [["publish-it", "pending"], ["receipt", "pending"]]],
    ], { dryRunPreview: served([{ id: "children-run", ...childPreview }, { id: "publish-it", ...childPreview }, { id: "receipt", ...needsLiveRun }]) });
    assert.deepEqual(labels(timeline), [["Previewed", [undefined, "Previewed"]], ["Partly run", ["Previewed", "Not run"]]]);
  });

  it.each([
    { name: "cannot be read", dryRunPreview: unreadable },
    { name: "has no source", dryRunPreview: { state: "unavailable", reason: "preview-authority-unavailable" } },
    { name: "is missing", dryRunPreview: undefined },
    { name: "lists no steps", dryRunPreview: served([]) },
  ])("says Not recorded and keeps recorded work when the result $name", ({ dryRunPreview }) => {
    const [read, part, other] = project(dryRun, [["read", "done", [["read-it", "done", 2]]], partStage, unrunStage], { dryRunPreview });
    assert.deepEqual(labels([read, part, other]),
      [[undefined, [undefined]], ["Partly recorded", [undefined, "Not recorded"]], ["Not recorded", [undefined, "Not recorded"]]]);
    assert.deepEqual([read, part, other].map(stage => stage.substeps.map(step => step.state)), [["completed"], ["completed", "pending"], ["skipped", "pending"]]);
    assert.equal(part.durationLabel, "3s");
    assert.ok(other.time !== undefined, "the recorded skip keeps its time");
  });

  it("says Not recorded for the later steps an older partial result does not list", () => {
    const filled = { id: "save", state: "exercised", detail: "Filled, verified and captured without submitting", submitNotClicked: true } as const;
    const timeline = project(dryRun, [partStage, unrunStage], { dryRunPreview: served([filled], "partial") });
    assert.deepEqual(labels(timeline), [["Previewed", [undefined, "Previewed"]], ["Not recorded", [undefined, "Not recorded"]]]);
  });

  it.each([
    { result: "a readable", dryRunPreview: served([{ id: "check", ...needsLiveRun }]), label: "Partly run" },
    { result: "an unreadable", dryRunPreview: unreadable, label: "Partly recorded" },
  ])("reads a half-finished check beside $result result as $label", ({ dryRunPreview, label }) => {
    const [stage] = project(dryRun, [["check", "pending", [["check", "pending", 4]]]], { dryRunPreview });
    assert.deepEqual(labels([stage]), [[label, [label]]]);
    assert.equal(stage.durationLabel, "4s");
  });

  it("keeps the time of a log line on a step whose preview cannot be read", () => {
    const timeline = project(dryRun, [["save", "pending", [["save-it", "pending"]]]], { dryRunPreview: unreadable, loggedNode: "save-it" });
    assert.deepEqual(labels(timeline), [["Not recorded", ["Not recorded"]]]);
    assert.ok(timeline[0].time !== undefined);
  });
});

it("says a finished live run has no record instead of claiming its save never ran", () => {
  assert.deepEqual(labels(project(liveRun, [partStage, unrunStage])),
    [["Partly recorded", [undefined, "Not recorded"]], ["Not recorded", [undefined, "Not recorded"]]]);
});

it.each(["failed", "cancelled"] as const)("marks what a %s run never reached", status => {
  const timeline = project({ status, outcome: ended(status) }, [
    partStage, ["stop", status, [["before", "pending"], ["stopped", status, 1], ["after", "pending"]]], ["later", "pending", [["later-it", "pending"]]],
  ]);
  assert.deepEqual(labels(timeline), [
    ["Partly recorded", [undefined, "Not recorded"]], [undefined, [undefined, undefined, "Not reached"]], ["Not reached", ["Not reached"]],
  ]);
});

describe("a cancelled run whose stopping step was not recorded", () => {
  const cancelled: Ending = { status: "cancelled", outcome: ended("cancelled") };
  const later: Stage = ["later", "pending", [["later-it", "pending"]]];

  const unproven: readonly Readonly<{ name: string; stages: readonly Stage[]; expected: ReturnType<typeof labels> }>[] = [
    { name: "a parent waiting on its child runs", stages: [["read", "done", [["read-it", "done", 2]]], ["children", "cancelled", [["children-run", "pending"], ["collect", "pending"]]], later],
      expected: [[undefined, [undefined]], [undefined, ["Not recorded", "Not recorded"]], ["Not recorded", ["Not recorded"]]] },
    { name: "a parent that prepared its child runs in the same step", stages: [["children", "cancelled", [["approve", "done", 1], ["skip-it", "skipped", 0], ["children-run", "pending"]]], later],
      expected: [[undefined, [undefined, undefined, "Not recorded"]], ["Not recorded", ["Not recorded"]]] },
    { name: "a dry run past a previewed child run", stages: [["documents", "cancelled", [["documents-run", "pending"]]], ["people", "pending", [["read", "done", 1], ["people-run", "pending"]]], later],
      expected: [[undefined, ["Not recorded"]], ["Partly recorded", [undefined, "Not recorded"]], ["Not recorded", ["Not recorded"]]] },
  ];
  it.each(unproven)("does not say Not reached for $name", ({ stages, expected }) => {
    const timeline = project(cancelled, stages);
    assert.deepEqual(labels(timeline), expected);
    assert.deepEqual(timeline.map(stage => stage.state === "cancelled"), stages.map(([, state]) => state === "cancelled"));
  });

  it("still says Not reached after a step that was recorded as cancelled", () => {
    const timeline = project(cancelled, [["stop", "cancelled", [["stopped", "cancelled", 1], ["children-run", "pending"]]], later]);
    assert.deepEqual(labels(timeline), [[undefined, [undefined, "Not reached"]], ["Not reached", ["Not reached"]]]);
    assert.equal(timeline[0].durationLabel, "1s");
  });

  const lastSteps: readonly Readonly<{ name: string; state: State; history: readonly Recorded[]; label: string }>[] = [
    { name: "a step without a recorded end", state: "active", history: [["last#1.1", "active"]], label: "Not recorded" },
    { name: "a review that is still open", state: "blocked", history: [["last", "blocked"]], label: "Not reached" },
    { name: "a review that was approved and opened again", state: "blocked", history: [["last", "blocked"], ["last", "done"], ["last", "blocked"]], label: "Not recorded" },
  ];
  it.each(lastSteps)("says $label for the child runs after $name", ({ state, history, label }) => {
    const timeline = project(cancelled, [["stop", "cancelled", [["last", state], ["children-run", "pending"]]], later], { history });
    assert.equal(timeline[0].substeps[1].statusLabel, label);
    assert.deepEqual(labels(timeline.slice(1)), [[label, [label]]]);
    assert.equal(timeline[0].state, "cancelled");
  });
});

describe.each(["failed", "cancelled"] as const)("a %s run that repeated the step it stopped in", stopped => {
  const labelAfter = (history: readonly Recorded[], member: Member = ["stop", stopped, 1]) => {
    const timeline = project({ status: stopped, outcome: ended(stopped) },
      [["read", stopped, [member, ["same-stage-child", "pending"]]], ["children", "pending", [["children-run", "pending"], ["collect", "pending"]]]], { history });
    const label = timeline[0].substeps[1].statusLabel;
    assert.deepEqual(labels(timeline.slice(1)), [[label, [label, label]]], "the same stage and the later stage agree");
    assert.deepEqual(timeline.map(stage => [stage.state, stage.durationLabel]), [[stopped, "1s"], ["pending", undefined]]);
    return label;
  };

  it("says Not reached only when no earlier pass can have gone further", () => {
    const histories: Readonly<Record<string, readonly [label: string, history: readonly Recorded[]]>> = {
      "first stop": ["Not reached", [["stop#1.1", stopped]]],
      "automatic retries in one claim": ["Not reached", [["stop#1.1", "failed"], ["stop#1.2", "failed"], ["stop#1.3", stopped]]],
      "paused before it finished, then repeated": ["Not reached", [["stop#1.1", "cancelled"], ["stop#2.1", stopped]]],
      "failed in an older attempt": ["Not reached", [["stop#1.1", "failed"], ["stop#2.1", stopped, 2]]],
      "first save stopped while preparing": ["Not reached", [["stop/probe#1", "done"], ["stop/prepare#1", stopped]]],
      "save paused while preparing, then repeated": ["Not reached",
        [["stop/probe#1", "done"], ["stop/prepare#1", "cancelled"], ["stop/probe#2", "done"], ["stop/prepare#2", stopped]]],
      "finished in an earlier claim": ["Not recorded", [["stop#1.1", "done"], ["stop#2.1", stopped]]],
      "finished in an earlier claim, then retried": ["Not recorded", [["stop#1.1", "done"], ["stop#2.1", "failed"], ["stop#2.2", stopped]]],
      "finished between two stops": ["Not recorded", [["stop#1.1", "cancelled"], ["stop#2.1", "done"], ["stop#3.1", stopped]]],
      "skipped in an earlier claim": ["Not recorded", [["stop#1.1", "skipped"], ["stop#2.1", stopped]]],
      "finished in an older attempt": ["Not recorded", [["stop#1.1", "done"], ["stop#2.1", stopped, 2]]],
      "earlier claim without a recorded end": ["Not recorded", [["stop#1.1", "active"], ["stop#2.1", stopped]]],
      "only pass without a recorded end": ["Not recorded", [["stop#1.1", "active"]]],
      "paused, then repeated without a recorded end": ["Not recorded", [["stop#1.1", "cancelled"], ["stop#2.1", "active"]]],
      "save checked again after it finished": ["Not recorded",
        [["stop/probe#1", "done"], ["stop/prepare#1", "done"], ["stop/commit#1", "done"], ["stop/verify#1", "done"], ["stop/reuse-probe#2", stopped]]],
      "save that may have been confirmed later": ["Not recorded", [["stop/probe#1", "done"], ["stop/prepare#1", "done"], ["stop/commit#1", stopped]]],
      "stop without a recorded place in the run": ["Not recorded", [["stop#1.1", stopped, 1, true]]],
      "save whose check stopped": ["Not recorded", [["stop/probe#1", "done"], ["stop/prepare#1", "done"], ["stop/commit#1", "done"], ["stop/verify#1", stopped]]],
    };
    assert.deepEqual(Object.fromEntries(Object.entries(histories).map(([name, [, history]]) => [name, labelAfter(history)])),
      Object.fromEntries(Object.entries(histories).map(([name, [label]]) => [name, label])));
  });

  it("reads a combined check from the node that stopped", () => {
    const combined: Member = ["check-one", stopped, 1, ["check-two"]];
    assert.equal(labelAfter([["check-one#1.1", "done"], ["check-two#1.1", stopped]], combined), "Not reached");
    assert.equal(labelAfter([["check-one#1.1", "done"], ["check-two#1.1", "done"], ["check-two#2.1", stopped]], combined), "Not recorded");
  });
});

describe("an ended run with a step whose end was not recorded", () => {
  const later: Stage = ["later", "pending", [["later-it", "pending"]]];
  type Lost = Readonly<{ name: string; status: "failed" | "cancelled" | "done"; stages: readonly Stage[]; expected: ReturnType<typeof labels>; states: readonly string[] }>;
  const lost: readonly Lost[] = [
    { name: "a crash in the middle of its first step", status: "failed", stages: [["read", "active", [["read-it", "active"], ["check-it", "pending"]]], later],
      expected: [["Not recorded", ["Not recorded", "Not recorded"]], ["Not recorded", ["Not recorded"]]], states: ["pending", "pending"] },
    { name: "a crash after part of a step finished", status: "failed", stages: [["read", "active", [["read-it", "done", 3], ["check-it", "active"]]], later],
      expected: [["Partly recorded", [undefined, "Not recorded"]], ["Not recorded", ["Not recorded"]]], states: ["pending", "pending"] },
    { name: "a crash while repeating a step", status: "failed", stages: [["read", "active", [["read-it", "active", 3]]], later],
      expected: [["Partly recorded", ["Partly recorded"]], ["Not recorded", ["Not recorded"]]], states: ["pending", "pending"] },
    { name: "a lost end before the step that failed", status: "failed", stages: [["read", "active", [["read-it", "active"]]], ["save", "failed", [["save-it", "failed", 1], ["file-it", "pending"]]], later],
      expected: [["Not recorded", ["Not recorded"]], [undefined, [undefined, "Not reached"]], ["Not reached", ["Not reached"]]], states: ["pending", "failed", "pending"] },
    { name: "a lost end inside the stage that failed", status: "failed", stages: [["save", "failed", [["read-it", "active"], ["save-it", "failed", 1], ["file-it", "pending"]]], later],
      expected: [[undefined, ["Not recorded", undefined, "Not reached"]], ["Not reached", ["Not reached"]]], states: ["failed", "pending"] },
    { name: "a lost end in the stage that was cancelled", status: "cancelled", stages: [["save", "cancelled", [["save-it", "active"]]], later],
      expected: [[undefined, ["Not recorded"]], ["Not recorded", ["Not recorded"]]], states: ["cancelled", "pending"] },
    { name: "a lost end in a run that completed", status: "done", stages: [["read", "active", [["read-it", "active"]]], ["save", "done", [["save-it", "done", 1]]]],
      expected: [["Not recorded", ["Not recorded"]], [undefined, [undefined]]], states: ["pending", "completed"] },
  ];

  it.each(lost)("never says In progress after $name", ({ status, stages, expected, states }) => {
    const timeline = project({ status, outcome: ended(status === "done" ? "done-with-warnings" : status) }, stages);
    assert.deepEqual(labels(timeline), expected);
    assert.deepEqual(timeline.map(stage => stage.state), states);
    assert.deepEqual(timeline.flatMap(stage => stage.substeps).filter(step => step.state === "active"), []);
    assert.ok(timeline[0].time !== undefined, "the recorded start keeps its time");
  });

  it.each([
    { result: "did not run", preview: needsLiveRun, label: "Not recorded" },
    { result: "was skipped", preview: { state: "skipped", detail: "Not needed for this run" }, label: "Not recorded" },
    { result: "completed", preview: { state: "exercised", detail: "Completed from recorded workflow evidence." }, label: "Not recorded" },
    { result: "was previewed", preview: childPreview, label: "Previewed" },
  ] as const)("reads a started dry-run step whose result says it $result as $label", ({ preview, label }) => {
    const [stage] = project(dryRun, [["save", "active", [["save-it", "active"]]]], { dryRunPreview: served([{ id: "save-it", ...preview }]) });
    assert.deepEqual(labels([stage]), [[label, [label]]]);
    assert.equal(stage.state, "pending");
  });
});

describe("a running run with an earlier step whose end was not recorded", () => {
  const read: Stage = ["read", "active", [["read-it", "active"]]];
  const save = (state: State): Stage => ["save", state, [["save-it", state], ["file-it", "pending"]]];
  type Passed = Readonly<{ name: string; stages: readonly Stage[]; history: readonly Recorded[]; expected: ReturnType<typeof labels>; states: readonly string[] }>;
  const plain = [undefined, [undefined]], plainPair = [undefined, [undefined, undefined]];
  const source = (state: State): Stage => ["source", state, [["source-it", state]]];
  const readAfter = (first: string, state: State): Stage => ["read", "active", [[first, state], ["read-it", "active"]]];
  const children: Stage = ["children", "pending", [["children-run", "pending"]]];
  const ownChild: Stage = ["read", "active", [["read-it", "active"], ["own-run", "pending"]]];
  const before: readonly Recorded[] = [["source-it#1.1", "done"], ["find-it#1.1", "done"], ["read-it#1.1", "active"]];

  const passed: readonly Passed[] = [
    { name: "a later stage is in progress", stages: [read, save("active")], history: [["read-it#1.1", "active"], ["save-it#1.1", "active"]],
      expected: [["Not recorded", ["Not recorded"]], plainPair], states: ["pending", "active"] },
    { name: "a later review is open", stages: [read, save("blocked")], history: [["read-it#1.1", "active"], ["save-it", "blocked"]],
      expected: [["Not recorded", ["Not recorded"]], plainPair], states: ["pending", "waiting"] },
    { name: "the run waits on the child runs of a later stage", stages: [read, ["children", "active", [["children-run", "pending"], ["collect", "pending"]]]],
      history: [["read-it#1.1", "active"]], expected: [["Not recorded", ["Not recorded"]], plainPair], states: ["pending", "active"] },
    { name: "part of its stage finished", stages: [["read", "active", [["open-it", "done", 2], ["read-it", "active"]]], save("active")],
      history: [["open-it#1.1", "done"], ["read-it#1.1", "active"], ["save-it#1.1", "active"]],
      expected: [["Partly recorded", [undefined, "Not recorded"]], plainPair], states: ["pending", "active"] },
    { name: "the next step of the same stage is in progress", stages: [["read", "active", [["read-it", "active"], ["check-it", "active"]]], ["save", "pending", [["save-it", "pending"]]]],
      history: [["read-it#1.1", "active"], ["check-it#1.1", "active"]],
      expected: [[undefined, ["Not recorded", undefined]], plain], states: ["active", "pending"] },
    { name: "a review in the same stage is open", stages: [["check", "blocked", [["read-it", "active"], ["review", "blocked"], ["approve", "pending"]]]],
      history: [["read-it#1.1", "active"], ["review", "blocked"]], expected: [[undefined, ["Not recorded", undefined, undefined]]], states: ["waiting"] },
    { name: "a child run of the same stage needs an answer", stages: [["document", "blocked", [["read-it", "active"], ["document-run", "pending"]]]],
      history: [["read-it#1.1", "active"]], expected: [[undefined, ["Not recorded", undefined]]], states: ["waiting"] },
    { name: "the next step of the same stage failed", stages: [["save", "failed", [["read-it", "active", 2], ["save-it", "failed", 1]]]],
      history: [["read-it#1.1", "active"], ["save-it#1.1", "failed"]], expected: [[undefined, ["Partly recorded", undefined]]], states: ["failed"] },
    { name: "an earlier stage runs again after the child runs", stages: [source("active"), readAfter("find-it", "done"), children], history: [...before, ["source-it#2.1", "active"]],
      expected: [plain, ["Partly recorded", [undefined, "Not recorded"]], plain], states: ["active", "pending", "pending"] },
    { name: "an earlier stage has run again and no step is open", stages: [source("done"), readAfter("find-it", "done"), children], history: [...before, ["source-it#2.1", "done"]],
      expected: [plain, ["Partly recorded", [undefined, "Not recorded"]], plain], states: ["completed", "pending", "pending"] },
    { name: "an earlier step of the same stage runs again", stages: [source("done"), readAfter("find-it", "active"), children],
      history: [...before, ["source-it#2.1", "done"], ["find-it#2.1", "active"]], expected: [plain, [undefined, [undefined, "Not recorded"]], plain], states: ["completed", "active", "pending"] },
    { name: "an earlier stage runs again before the child run of its own stage", stages: [source("active"), ownChild], history: [["source-it#1.1", "done"], ["read-it#1.1", "active"], ["source-it#2.1", "active"]],
      expected: [plain, ["Not recorded", ["Not recorded", undefined]]], states: ["active", "pending"] },
    { name: "its own stage can be waiting on a child run after the repeat", stages: [source("done"), ownChild], history: [["source-it#1.1", "done"], ["read-it#1.1", "active"], ["source-it#2.1", "done"]],
      expected: [plain, [undefined, ["Not recorded", undefined]]], states: ["completed", "active"] },
  ];
  it.each(passed)("stops saying In progress once $name", ({ stages, history, expected, states }) => {
    const timeline = project(open("running"), stages, { history });
    assert.deepEqual(labels(timeline), expected);
    assert.deepEqual(timeline.map(stage => stage.state), states);
    assert.equal(timeline.flatMap(stage => stage.substeps).find(step => step.id === "read-it")?.state, "pending");
  });

  const live: readonly Omit<Passed, "expected" | "states">[] = [
    { name: "nothing is recorded after it", stages: [read, save("pending")], history: [["read-it#1.1", "active"]] },
    { name: "it runs again after the later step", stages: [read, save("done")], history: [["read-it#1.1", "done"], ["save-it#1.1", "done"], ["read-it#2.1", "active"]] },
    { name: "the later step was only skipped", stages: [read, save("skipped")], history: [["read-it#1.1", "active"], ["save-it#1.1", "skipped"]] },
  ];
  it.each(live)("stays in progress while $name and stops once the later step starts", ({ stages, history }) => {
    const timeline = project(open("running"), stages, { history });
    assert.deepEqual(labels(timeline), [plain, plainPair]);
    assert.deepEqual([timeline[0].state, timeline[0].substeps[0].state], ["active", "active"]);
    const started = project(open("running"), [read, save("active")], { history: [...history, ["save-it#3.1", "active"]] });
    assert.deepEqual(labels(started), [["Not recorded", ["Not recorded"]], plainPair]);
    assert.deepEqual(started.map(stage => stage.state), ["pending", "active"]);
  });

  type Reading = Readonly<{ stages: readonly Stage[]; history: readonly Recorded[] }>;
  const retried: readonly Readonly<{ name: string; over: Reading; running: Reading; state: string }>[] = [
    { name: "a later step of its stage failed", state: "failed",
      over: { stages: [["save", "failed", [["read-it", "active"], ["save-it", "failed", 1]]]], history: [["read-it#1.1", "active"], ["save-it#1.1", "failed"]] },
      running: { stages: [["save", "failed", [["read-it", "active", 2], ["save-it", "failed", 1]]]],
        history: [["read-it#1.1", "done"], ["save-it#1.1", "failed"], ["read-it#2.1", "active"]] } },
    { name: "a review of its stage was answered", state: "active",
      over: { stages: [["check", "blocked", [["read-it", "active"], ["review", "blocked"]]]], history: [["read-it#1.1", "active"], ["review", "blocked"]] },
      running: { stages: [["check", "active", [["read-it", "active"], ["review", "done"]]]],
        history: [["read-it#1.1", "active"], ["review", "blocked"], ["review", "done"], ["read-it#2.1", "active"]] } },
    { name: "an earlier stage ran again", state: "active",
      over: { stages: [source("done"), read], history: [["source-it#1.1", "done"], ["read-it#1.1", "active"], ["source-it#2.1", "done"]] },
      running: { stages: [source("done"), read], history: [["source-it#1.1", "done"], ["read-it#1.1", "active"], ["source-it#2.1", "done"], ["read-it#2.1", "active"]] } },
    { name: "an earlier stage was only skipped", state: "active",
      over: { stages: [source("done"), read], history: [["source-it#1.1", "skipped"], ["read-it#1.1", "active"], ["source-it#2.1", "done"]] },
      running: { stages: [source("skipped"), read], history: [["source-it#1.1", "done"], ["read-it#1.1", "active"], ["source-it#2.1", "skipped"]] } },
  ];
  it.each(retried)("says In progress only while the step can still be running after $name", ({ over, running, state }) => {
    const readIt = ({ stages, history }: Reading) => {
      const timeline = project(open("running"), stages, { history });
      const stage = timeline.find(({ substeps }) => substeps.some(step => step.id === "read-it"));
      const step = stage?.substeps.find(({ id }) => id === "read-it");
      return { stage: [stage?.state, stage?.statusLabel], step: [step?.state, step?.statusLabel] };
    };
    assert.deepEqual(readIt(over).step, ["pending", "Not recorded"]);
    assert.deepEqual(readIt(running), { stage: [state, undefined], step: ["active", undefined] });
  });
});

it.each(["queued", "running", "cancelling", "awaiting-approval", "blocked", "interrupted"])("labels unfinished steps after a run ends and leaves them upcoming in a %s run", status => {
  const stages: readonly Stage[] = [["read", "done", [["read-it", "done", 2]]], ["save", "pending", [["save-it", "pending"]]]];
  assert.deepEqual(labels(project(open(status), stages)), [[undefined, [undefined]], [undefined, [undefined]]]);
  assert.deepEqual(labels(project(dryRun, stages)), [[undefined, [undefined]], ["Not recorded", ["Not recorded"]]]);
});
