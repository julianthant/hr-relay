import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NotePageSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-log-projection.js";
import { AT, detail, nativeOf, OTHER, page, RUN } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

type State = "pending" | "done" | "skipped" | "failed" | "cancelled" | "active";
type Member = readonly [nodeId: string, state: State, durationSec?: number];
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

function project({ status, outcome }: Ending, stages: readonly Stage[], logs: Readonly<{ dryRunPreview?: unknown; loggedNode?: string }> = {}) {
  const base = detail();
  const steps = stages.map(([key, state, members]) => ({ key, label: key, state,
    ...(members.some(([, , seconds]) => seconds !== undefined) && { durationSec: members.reduce((sum, [, , seconds = 0]) => sum + seconds, 0) }),
    members: members.map(([nodeId, memberState, durationSec]) => ({ nodeId, categoryKey: key, label: nodeId, state: memberState,
      ...(durationSec !== undefined && { durationSec }) })) }));
  const events = stages.flatMap(([key, , members]) => members.flatMap(([nodeId, state]) => state === "pending" ? [] : [{ key, nodeId, state }]))
    .map(({ key, nodeId, state }, index) => {
      const native = nativeOf(RUN, index + 10, nodeId);
      return { native, categoryKey: key, noteId: native.eventId, sequence: index, at: AT, label: nodeId, state,
        notRun: state === "skipped" ? { state: "present", reason: "condition-false" } : { state: "absent", reason: "ran" } };
    });
  const shownDetail = RunDetailWireSchema.parse({ ...base, header: { ...base.header, status }, outcome, timeline: { steps, events } });
  const { loggedNode, dryRunPreview } = logs;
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

  it("still says Not reached after a step that was recorded as cancelled or left open", () => {
    for (const state of ["cancelled", "active"] as const) {
      const timeline = project(cancelled, [["stop", "cancelled", [["stopped", state, 1], ["children-run", "pending"]]], later]);
      assert.deepEqual(labels(timeline), [[undefined, [undefined, "Not reached"]], ["Not reached", ["Not reached"]]], state);
      assert.equal(timeline[0].durationLabel, "1s");
    }
  });
});

it.each(["queued", "running", "cancelling", "awaiting-approval", "blocked", "interrupted"])("labels unfinished steps after a run ends and leaves them upcoming in a %s run", status => {
  const stages: readonly Stage[] = [["read", "done", [["read-it", "done", 2]]], ["save", "pending", [["save-it", "pending"]]]];
  assert.deepEqual(labels(project(open(status), stages)), [[undefined, [undefined]], [undefined, [undefined]]]);
  assert.deepEqual(labels(project(dryRun, stages)), [[undefined, [undefined]], ["Not recorded", ["Not recorded"]]]);
});
