import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { passedStages } from "../../../src/dashboard/state/run-log-passed-stages.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-log-projection.js";
import { claimedLogView } from "../../../src/dashboard/surfaces/run-detail/logs/duo-wait-model.js";
import { LOG_TIMELINE_STYLES, pauseTimeline, runStatusTimeline, type LogTimelineStage, type LogTimelineSubstep } from "../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { NotePageSchema, RunDetailSectionResponseSchema, RunDetailWireSchema, type RunDetailSectionResponse, type RunDetailWire } from "../../../src/models/dashboard/run-detail.js";
import { projectRunTimeline } from "../../../src/workflow-kit/workflow-definition.js";
import { FIXTURE_PARKED_WRITE } from "../../support/fixtures/dashboard/run-detail/gates-park.js";
import { AT, RUN, detail, longPage, nativeOf } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

type ServedState = NonNullable<RunDetailWire["timeline"]["steps"]>[number]["state"];
type ServedStep = readonly [key: string, state: ServedState, members: Readonly<Record<string, ServedState>>];
type ServedEvent = readonly [nodeId: string, state: ServedState, attempt?: number];
type ServedRun = Readonly<{
  steps: readonly ServedStep[];
  events: readonly ServedEvent[];
  childWait?: string;
  ended?: boolean;
  preview?: unknown;
  notes?: readonly (readonly [nodeId: string, attempt: number])[];
  status?: RunDetailWire["header"]["status"];
  seconds?: Readonly<Record<string, number>>;
}>;

const ATTEMPT = 2;
const APPROVE: ServedStep = ["approve", "active", { compare: "skipped", approval: "pending", employee: "done" }];
const TERMINATIONS: ServedStep = ["terminations", "done", { pending: "done" }];
const UCPATH: ServedStep = ["ucpath", "active", { open: "active", save: "pending" }];
const APPROVED: readonly ServedEvent[] = [["compare", "skipped"], ["employee", "done"]];
const REACHED_UCPATH: readonly ServedEvent[] = [...APPROVED, ["pending", "done"], ["open", "active"]];

function servedDetail({ steps, events, childWait, ended = false, preview, status, seconds = {} }: ServedRun) {
  const base = detail();
  const live = steps.some(([key, state]) => key === childWait && state === "blocked") ? "blocked" : "running";
  const categoryOf = (nodeId: string) => steps.find(([, , members]) => Object.hasOwn(members, nodeId))?.[0];
  const served = events.map(([nodeId, state, attempt = ATTEMPT], index) => {
    const native = { ...nativeOf(RUN, index + 1, nodeId), attempt };
    return { native, categoryKey: categoryOf(nodeId), noteId: native.eventId, sequence: native.order, at: AT, label: nodeId, state,
      notRun: { state: "absent", reason: "not needed here" } };
  });
  return RunDetailWireSchema.parse({ ...base,
    header: { ...base.header, status: status ?? (ended ? "failed" : live), attempt: ATTEMPT },
    ...(ended ? { outcome: preview === undefined ? { state: "terminal", result: "failed", completedAt: AT }
      : { state: "terminal", result: "partial", rehearsal: true, completedAt: AT } } : {}),
    timeline: { events: served.toReversed(), steps: steps.map(([key, state, members]) => ({ key, label: key, state,
      ...(key === childWait ? { childWait: true } : {}),
      members: Object.entries(members).map(([nodeId, member]) => ({ nodeId, categoryKey: key, label: nodeId, state: member, durationSec: seconds[nodeId],
        ...(member === "replayed" ? { replayedFrom: { attempt: 1 } } : {}) })) })) } });
}

function logsOf(run: ServedRun, sections: readonly RunDetailSectionResponse[] = []) {
  const notes = (run.notes ?? []).map(([nodeId, attempt], sequence) => {
    const native = { ...nativeOf(RUN, 100 + sequence, nodeId), attempt };
    return { native, noteId: native.eventId, runId: RUN, sequence, at: AT, level: "info", message: `Recorded ${nodeId}` };
  });
  const logs = NotePageSchema.parse({ ...longPage(0), notes, ...(run.preview === undefined ? {} : { dryRunPreview: run.preview }),
    rows: notes.map(note => ({ kind: "note", native: note.native, logId: note.noteId, sequence: note.sequence, note })) });
  return projectRunLogs({ detail: servedDetail(run), logs, sections, unavailableEvidence: [] }, { artifactUrl: id => id });
}

const timelineOf = (run: ServedRun): readonly LogTimelineStage[] => logsOf(run).timeline;

const labelOf = ({ statusLabel, state }: LogTimelineSubstep) => statusLabel ?? LOG_TIMELINE_STYLES[state].label;
const labelsOf = (steps: readonly LogTimelineSubstep[]) => Object.fromEntries(steps.map(step => [step.id, labelOf(step)]));

it("uses only the unambiguous served preview fact for the matching member on an ended rehearsal", () => {
  const wouldPrepare = { state: "exercised", detail: "Filled, verified and captured without submitting", submitNotClicked: true };
  const alreadyPresent = { state: "exercised", detail: "Already in UCPath; the form was not staged." };
  const preview = { state: "available", coverage: "partial", stages: [
    { id: "save", label: "Save", ...wouldPrepare },
    { id: "present", label: "Present", ...alreadyPresent },
    { id: "contradiction", label: "Contradiction", ...alreadyPresent, submitNotClicked: true },
    { id: "elsewhere", label: "Same display label", ...wouldPrepare },
    { id: "replay", label: "Replayed", ...alreadyPresent },
    { id: "corrupt", label: "Repeated", ...alreadyPresent },
    { id: "corrupt", label: "Repeated", ...wouldPrepare },
  ] };
  const [stage] = timelineOf({ ended: true, status: "done", preview,
    steps: [["write", "active", { save: "pending", present: "done", replay: "replayed", contradiction: "active", unknown: "pending", corrupt: "active", skip: "skipped" }]],
    events: [["present", "done"], ["replay", "done", 1], ["contradiction", "active"], ["corrupt", "active"], ["skip", "skipped"]] });
  assert.equal(labelOf(stage), "Partly recorded");
  assert.deepEqual(labelsOf(stage.substeps), { save: "Previewed", present: "Already present", replay: "Done", contradiction: "Partly recorded",
    unknown: "Not recorded", corrupt: "Partly recorded", skip: "Skipped" });
  assert.equal(stage.substeps.find(step => step.id === "present")?.state, "completed");
  const [live] = timelineOf({ preview, steps: [["write", "active", { save: "active" }]], events: [["save", "active"]] });
  assert.equal(labelOf(live), "In progress");
  assert.equal(labelOf(live.substeps[0]), "In progress");
});

it("does not count a prior attempt's note or span as current activity", () => {
  const { timeline, steps } = logsOf({ ended: true, status: "done",
    steps: [["prior", "pending", { earlier: "pending" }], TERMINATIONS],
    events: [["earlier", "done", 1], ["pending", "done"]],
    notes: [["earlier", 1]] });
  assert.deepEqual(labelsOf(timeline), { prior: "Upcoming", terminations: "Done" });
  assert.deepEqual(labelsOf(timeline[0].substeps), { earlier: "Upcoming" });
  const historical = steps.find(step => step.entries.some(entry => entry.kind === "note" && entry.message === "Recorded earlier"));
  assert.ok(historical);
  const target = steps.find(step => step.id === timeline[0].stepId);
  assert.ok(target?.entries.some(entry => entry.kind === "note" && entry.message === "Earlier · Done"), "the stage still links to its earlier log");
});

it("preserves current activity on either side of a failure without crediting older notes", () => {
  const checks: ServedStep = ["checks", "failed", { failed: "failed", gap: "pending", after: "pending", timed: "pending", missed: "pending" }];
  const later: ServedStep = ["later", "pending", { later: "pending", prior: "pending" }];
  const unreached: ServedStep = ["unreached", "pending", { never: "pending" }];
  const [failed, untouched, observed] = timelineOf({ ended: true, steps: [checks, unreached, later], events: [["failed", "failed"]],
    notes: [["after", ATTEMPT], ["later", ATTEMPT], ["prior", 1]], seconds: { timed: 0 } });
  assert.equal(labelOf(failed), "Failed");
  assert.deepEqual(labelsOf(failed.substeps), { failed: "Failed", gap: "Not reached", after: "Partly recorded", timed: "Partly recorded", missed: "Not reached" });
  assert.equal(labelOf(untouched), "Not reached");
  assert.deepEqual(labelsOf(untouched.substeps), { never: "Not reached" });
  assert.equal(labelOf(observed), "Partly recorded");
  assert.deepEqual(labelsOf(observed.substeps), { later: "Partly recorded", prior: "Not recorded" });
  const [, unreachedAfterFailure] = timelineOf({ ended: true, steps: [checks, unreached], events: [["failed", "failed"]],
    notes: [["never", 1]] });
  assert.equal(labelOf(unreachedAfterFailure), "Not reached");
});

describe("a running run's timeline after it moves past a step with missing outcomes", () => {
  it("keeps recorded outcomes and names only the missing ones", () => {
    const [approve] = timelineOf({ steps: [APPROVE, TERMINATIONS, UCPATH], events: REACHED_UCPATH });
    assert.equal(labelOf(approve), "Partly recorded");
    assert.deepEqual(labelsOf(approve.substeps), { compare: "Skipped", approval: "Not recorded", employee: "Done" });
  });

  it("keeps the measured part of a substep that ran again and lost its end", () => {
    const [approve] = timelineOf({ steps: [["approve", "active", { approval: "active" }], UCPATH], events: [["approval", "done"], ["approval", "active"], ["open", "active"]], seconds: { approval: 2 } });
    assert.deepEqual([labelOf(approve), ...approve.substeps.map(labelOf)], ["Partly recorded", "Partly recorded"]);
    assert.equal(approve.substeps[0].durationLabel, "2s");
  });

  it.each([
    { name: "only the step with the newest event is in progress",
      steps: [APPROVE, TERMINATIONS, UCPATH], events: REACHED_UCPATH,
      expected: { approve: "Partly recorded", terminations: "Done", ucpath: "In progress" } },
    { name: "a substep whose end was lost does not hold its step open",
      steps: [["approve", "active", { employee: "done", approval: "active" }], ["terminations", "active", { pending: "active" }], UCPATH], events: [["employee", "done"], ["approval", "active"], ["pending", "active"], ["open", "active"]],
      expected: { approve: "Partly recorded", terminations: "Partly recorded", ucpath: "In progress" } },
    { name: "the current step stays in progress between two substeps",
      steps: [APPROVE, TERMINATIONS, ["ucpath", "active", { open: "done", save: "pending" }]], events: [...APPROVED, ["pending", "done"], ["open", "done"]],
      expected: { approve: "Partly recorded", terminations: "Done", ucpath: "In progress" } },
    { name: "a step that waits on child runs stays in progress before the newest event",
      childWait: "lookup", steps: [APPROVE, ["lookup", "active", { child: "pending" }], TERMINATIONS], events: [...APPROVED, ["pending", "done"]],
      expected: { approve: "Partly recorded", lookup: "In progress", terminations: "Done" } },
    { name: "a step that waits on child runs stays in progress after a finished step",
      steps: [APPROVE, TERMINATIONS, ["filing", "active", { file: "pending" }]], events: [...APPROVED, ["pending", "done"]],
      expected: { approve: "Partly recorded", terminations: "Done", filing: "In progress" } },
    { name: "the step directly before a wait on child runs is not in progress",
      steps: [APPROVE, ["lookup", "active", { child: "pending" }]], events: APPROVED,
      expected: { approve: "Partly recorded", lookup: "In progress" } },
    { name: "the step directly before a blocked wait on child runs is not in progress",
      childWait: "lookup", steps: [APPROVE, ["lookup", "blocked", { child: "pending" }]], events: APPROVED,
      expected: { approve: "Partly recorded", lookup: "Waiting" } },
    { name: "a reopened wait stays in progress when its substeps are done and a later step finished",
      childWait: "retention", steps: [APPROVE, ["retention", "active", { people: "done", rows: "done" }], ["publication", "done", { publish: "done" }]],
      events: [...APPROVED, ["people", "done"], ["rows", "done"], ["publish", "done"]],
      expected: { approve: "Partly recorded", retention: "In progress", publication: "Done" } },
    { name: "a reopened wait is the only step in progress when the newest step has a missing outcome",
      childWait: "retention", steps: [["retention", "active", { people: "done", rows: "done" }], ["publication", "active", { save: "done", publish: "pending" }]],
      events: [["people", "done"], ["rows", "done"], ["save", "done"]],
      expected: { retention: "In progress", publication: "Partly recorded" } },
    { name: "a blocked reopened wait with done and pending substeps leaves no other step in progress",
      childWait: "retention", steps: [["retention", "blocked", { people: "done", rows: "pending" }], ["publication", "active", { save: "done", publish: "pending" }]],
      events: [["people", "done"], ["save", "done"]],
      expected: { retention: "Waiting", publication: "Partly recorded" } },
    { name: "a repeated step is the current step again",
      steps: [["check", "active", { read: "done", match: "pending" }], APPROVE, TERMINATIONS], events: [["read", "done"], ["pending", "done"], ["employee", "done"]],
      expected: { check: "Partly recorded", approve: "In progress", terminations: "Done" } },
    { name: "an event of an earlier attempt does not move the run",
      steps: [["check", "active", { read: "done", match: "pending" }], APPROVE, ["ucpath", "pending", { open: "pending" }]], events: [["read", "done"], ["employee", "done"], ["open", "done", 1]],
      expected: { check: "Partly recorded", approve: "In progress", ucpath: "Upcoming" } },
    { name: "a step that runs again is the only step in progress before a partly recorded step",
      steps: [["documents", "active", { upload: "done", read: "active" }], ["roster", "active", { choice: "done", requests: "pending" }]],
      events: [["upload", "done"], ["read", "done"], ["choice", "done"], ["read", "active"]],
      expected: { documents: "In progress", roster: "Partly recorded" } },
    { name: "a partly recorded step is in progress again once the repeated step before it ends",
      steps: [APPROVE, ["documents", "done", { read: "done" }], ["roster", "active", { choice: "done", requests: "pending" }]],
      events: [...APPROVED, ["read", "done"], ["choice", "done"], ["read", "done"]],
      expected: { approve: "Partly recorded", documents: "Done", roster: "In progress" } },
    { name: "a step that runs again after its wait ended is the only step in progress",
      steps: [["retention", "active", { people: "active", rows: "done" }], ["publication", "active", { save: "done", publish: "pending" }]],
      events: [["people", "done"], ["rows", "done"], ["save", "done"], ["people", "active"]],
      expected: { retention: "In progress", publication: "Partly recorded" } },
    { name: "a wait with done and pending substeps is in progress after a step with a missing outcome",
      steps: [APPROVE, ["lookup", "active", { search: "done", child: "pending" }]], events: [["search", "done"], ...APPROVED],
      expected: { approve: "Partly recorded", lookup: "In progress" } },
    { name: "an open review in the newest step leaves no later step in progress",
      steps: [["documents", "blocked", { read: "done", review: "blocked" }], ["roster", "active", { choice: "done", requests: "pending" }]],
      events: [["choice", "done"], ["read", "done"], ["review", "blocked"]],
      expected: { documents: "Waiting", roster: "Partly recorded" } },
    { name: "the last partly recorded step is in progress before the attempt records an event",
      steps: [["check", "active", { read: "replayed", match: "pending" }], ["roster", "active", { choice: "replayed", requests: "pending" }], ["ucpath", "pending", { open: "pending" }]],
      events: [["read", "done", 1], ["choice", "done", 1]],
      expected: { check: "Partly recorded", roster: "In progress", ucpath: "Upcoming" } },
    { name: "waiting, failed and cancelled steps keep their state",
      steps: [["check", "blocked", { read: "blocked" }], ["match", "failed", { compared: "failed" }], ["roster", "cancelled", { row: "cancelled" }], APPROVE, UCPATH], events: [...APPROVED, ["open", "active"]],
      expected: { check: "Waiting", match: "Failed", roster: "Cancelled", approve: "Partly recorded", ucpath: "In progress" } },
  ] satisfies readonly (ServedRun & { name: string; expected: Record<string, string> })[])("$name", ({ expected, ...run }) => {
    assert.deepEqual(labelsOf(timelineOf(run)), expected);
  });

  it.each([
    { name: "a running wait with finished and open substeps before a later partly recorded step", childWait: "lookup",
      steps: [["lookup", "active", { search: "done", child: "pending" }], ["roster", "active", { choice: "done", requests: "pending" }]],
      events: [["search", "done"], ["choice", "done"]],
      expected: { lookup: "In progress", roster: "Partly recorded" } },
    { name: "a blocked wait whose substep is also blocked", childWait: "lookup",
      steps: [["lookup", "blocked", { search: "done", child: "blocked" }], ["roster", "active", { choice: "done", requests: "pending" }]],
      events: [["search", "done"], ["child", "blocked"], ["choice", "done"]],
      expected: { lookup: "Waiting", roster: "Partly recorded" } },
    { name: "the later wait after Resume, not the earlier one that lost its end", childWait: "second",
      steps: [["first", "active", { child: "active" }], ["second", "active", { prepare: "done", next: "pending" }]],
      events: [["prepare", "done"], ["child", "active"]],
      expected: { first: "Partly recorded", second: "In progress" } },
    { name: "the later wait after Resume, not earlier checks without a record", childWait: "second",
      steps: [["checks", "active", { compare: "pending" }], ["second", "active", { prepare: "done", next: "pending" }]],
      events: [["prepare", "done"]],
      expected: { checks: "Not recorded", second: "In progress" } },
  ] satisfies readonly (ServedRun & { name: string; expected: Record<string, string> })[])("follows the served child wait: $name", ({ expected, ...run }) => {
    assert.deepEqual(labelsOf(timelineOf(run)), expected);
  });

  it("keeps each recorded outcome in the step that waits on child runs", () => {
    const [lookup] = timelineOf({ childWait: "lookup", events: [["search", "done"], ["compare", "skipped"], ["choice", "done"]],
      steps: [["lookup", "active", { search: "done", compare: "skipped", child: "pending" }], ["roster", "active", { choice: "done", requests: "pending" }]] });
    assert.equal(labelOf(lookup), "In progress");
    assert.deepEqual(labelsOf(lookup.substeps), { search: "Done", compare: "Skipped", child: "Upcoming" });
  });

  it.each([
    { name: "one open step before the newest event",
      steps: [["lookup", "active", { child: "pending" }], UCPATH], events: [["open", "active"]],
      expected: { lookup: "Not recorded", ucpath: "In progress" } },
    { name: "two open steps that could both wait",
      steps: [["identities", "active", { person: "pending" }], ["signers", "active", { signer: "pending" }], TERMINATIONS], events: [["pending", "done"]],
      expected: { identities: "Not recorded", signers: "Not recorded", terminations: "Done" } },
  ] satisfies readonly (ServedRun & { name: string; expected: Record<string, string> })[])("does not guess a child wait the server did not name: $name", ({ expected, ...run }) => {
    assert.deepEqual(labelsOf(timelineOf(run)), expected);
  });

  it.each([
    { name: "a retired node", current: "ucpath" },
    { name: "a retired node beside a declared step with the same key", current: "historical-steps" },
  ])("does not read the run's position from Historical steps ($name)", ({ current }) => {
    const historical = projectRunTimeline([{ key: current, label: current, nodes: [] }], [{ id: "retired", label: "Retired" }]).at(-1)?.key;
    assert.ok(historical !== undefined && historical !== current);
    const timeline = timelineOf({ steps: [APPROVE, [current, "active", { open: "done", save: "pending" }], [historical, "blocked", { retired: "blocked" }]],
      events: [...APPROVED, ["open", "done"], ["retired", "blocked"]] });
    assert.deepEqual(labelsOf(timeline), { approve: "Partly recorded", [current]: "In progress", [historical]: "Waiting" });
  });

  it("shows Historical steps in progress only when no other step is open", () => {
    const historical = projectRunTimeline([{ key: "ucpath", label: "ucpath", nodes: [] }], [{ id: "retired", label: "Retired" }]).at(-1)?.key;
    assert.ok(historical !== undefined && historical !== "ucpath");
    const retired: ServedStep = [historical, "active", { retired: "active" }];
    const events: readonly ServedEvent[] = [["open", "done"], ["retired", "active"]];
    const beside = timelineOf({ steps: [["ucpath", "active", { open: "done", save: "pending" }], retired], events });
    assert.deepEqual(labelsOf(beside), { ucpath: "In progress", [historical]: "Partly recorded" });
    const alone = timelineOf({ steps: [["ucpath", "done", { open: "done" }], retired], events });
    assert.deepEqual(labelsOf(alone), { ucpath: "Done", [historical]: "In progress" });
  });

  it("names a substep that started without a recorded finish Partly recorded", () => {
    const [approve] = timelineOf({ steps: [["approve", "active", { employee: "active", approval: "pending" }], UCPATH], events: [["employee", "active"], ["open", "active"]] });
    assert.equal(labelOf(approve), "Partly recorded");
    assert.deepEqual(labelsOf(approve.substeps), { employee: "Partly recorded", approval: "Not recorded" });
  });

  it("does not take measured reference checks for a wait on child runs", () => {
    const [check, ucpath] = timelineOf({ steps: [["check", "active", { read: "pending", compare: "pending" }], UCPATH], events: [["compare", "done"], ["open", "active"]], seconds: { compare: 0 } });
    assert.deepEqual([check, ucpath].map(labelOf), ["Partly recorded", "In progress"]);
    assert.deepEqual(labelsOf(check.substeps), { read: "Not recorded", compare: "Partly recorded" });
  });

  it.each([
    { name: "Paused", show: (timeline: readonly LogTimelineStage[]) => pauseTimeline(timeline, "paused") },
    { name: "Interrupted", show: (timeline: readonly LogTimelineStage[]) => runStatusTimeline(timeline, "interrupted") },
    { name: "Cancelling", show: (timeline: readonly LogTimelineStage[]) => runStatusTimeline(timeline, "cancelling") },
  ])("shows $name on the current step only", ({ name, show }) => {
    const timeline = timelineOf({ steps: [APPROVE, TERMINATIONS, UCPATH], events: REACHED_UCPATH });
    assert.deepEqual(labelsOf(show(timeline)), { approve: "Partly recorded", terminations: "Done", ucpath: name });
  });

  it.each([
    { name: "In progress", claim: { time: "09:31:00" } },
    { name: "Duo", claim: { time: "09:31:00", duoSystem: "UCPath" } },
  ])("shows $name on the next step before its first event", ({ name, claim }) => {
    const timeline = timelineOf({ steps: [APPROVE, TERMINATIONS, ["ucpath", "pending", { open: "pending" }]], events: [...APPROVED, ["pending", "done"]] });
    assert.deepEqual(labelsOf(claimedLogView({ steps: [], timeline }, claim).timeline), { approve: "Partly recorded", terminations: "Done", ucpath: name });
  });

  it("shows Duo on one step before the attempt records an event", () => {
    const timeline = timelineOf({ steps: [["check", "active", { read: "replayed", match: "pending" }], ["ucpath", "active", { open: "replayed", save: "pending" }]], events: [] });
    const shown = claimedLogView({ steps: [], timeline }, { time: "09:31:00", duoSystem: "UCPath" }).timeline;
    assert.deepEqual(labelsOf(shown), { check: "Partly recorded", ucpath: "Duo" });
    assert.deepEqual(shown.map(({ substeps }) => labelsOf(substeps)), [{ read: "Done", match: "Not recorded" }, { open: "Done", save: "Upcoming" }]);
  });
  it("keeps partial members recorded and only shows UCPath in progress while live", () => {
    const run = { steps: [APPROVE, TERMINATIONS, UCPATH], events: REACHED_UCPATH };
    const live = timelineOf(run), ended = timelineOf({ ...run, ended: true });
    assert.deepEqual([live, ended].map(stages => stages.map(stage => stage.state)), [["unrecorded", "completed", "active"], ["unrecorded", "completed", "unrecorded"]]);
    assert.deepEqual(labelsOf(live), { approve: "Partly recorded", terminations: "Done", ucpath: "In progress" });
    assert.deepEqual(labelsOf(live[2].substeps), { open: "In progress", save: "Upcoming" });
    assert.deepEqual(labelsOf(ended), { approve: "Partly recorded", terminations: "Done", ucpath: "Partly recorded" });
    assert.deepEqual(ended.map(stage => labelsOf(stage.substeps)), [{ compare: "Skipped", approval: "Not recorded", employee: "Done" },
      { pending: "Done" }, { open: "Partly recorded", save: "Not recorded" }]);
  });
});

const PARKED_NATIVE = { ...nativeOf(RUN, 40, "save"), attempt: ATTEMPT };
const parkedWrite = (decision: Readonly<Record<string, unknown>> = {}) => RunDetailSectionResponseSchema.parse({ section: "parked-write",
  payload: { ...FIXTURE_PARKED_WRITE, runId: RUN, runAttempt: ATTEMPT, native: PARKED_NATIVE, decision: { ...FIXTURE_PARKED_WRITE.decision, ...decision } } });
const answer = { optionId: "saved", label: "Saved", at: AT, actor: { kind: "person" } };
const FINALIZE: ServedStep = ["finalize", "pending", { finish: "pending" }];
const WITHOUT_SAVE: ServedRun = { status: "blocked", steps: [APPROVE, TERMINATIONS, ["ucpath", "active", { open: "active" }]], events: REACHED_UCPATH };

function submitting(recorded: "active" | "done" | "failed", status: ServedRun["status"] = "blocked"): ServedRun {
  return { status, steps: [APPROVE, TERMINATIONS, ["ucpath", recorded, { open: "done", save: recorded }], FINALIZE],
    events: [["save", "failed", 1], ...APPROVED, ["pending", "done"], ["open", "done"], ["save", recorded]] };
}

const messagesOf = ({ steps }: ReturnType<typeof logsOf>) => steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "note" ? [entry.message] : []));
const runningNotes = ({ steps }: ReturnType<typeof logsOf>) => steps.flatMap(step => step.entries.filter(entry => entry.kind === "note" && entry.state === "active"));

describe("a blocked run's timeline while a write waits for its answer", () => {
  it.each((["write-parked", "write-unknown", "read-back-failed"] as const).flatMap(type => [
    { type, recorded: "active" as const, save: "Parked", last: "Save · Write parked" },
    { type, recorded: "done" as const, save: "Done", last: "Save · Done" },
    { type, recorded: "failed" as const, save: "Failed", last: "Save · Failed" },
  ]))("shows the $type step as Parked when its save was recorded $recorded", ({ type, recorded, save, last }) => {
    const logs = logsOf(submitting(recorded), [parkedWrite({ type })]);
    assert.deepEqual(labelsOf(logs.timeline), { approve: "Partly recorded", terminations: "Done", ucpath: "Parked", finalize: "Upcoming" });
    assert.deepEqual(labelsOf(logs.timeline[2].substeps), { open: "Done", save });
    assert.equal(messagesOf(logs).at(-1), last);
    assert.equal(messagesOf(logs)[0], "Save · Failed", "the first attempt's outcome changed");
  });

  it("stops the running line of the parked save and keeps the first attempt's line", () => {
    const events: readonly ServedEvent[] = [["save", "active", 1], ...APPROVED, ["save", "active"]];
    const parked = logsOf({ ...submitting("active"), events }, [parkedWrite()]);
    const running = logsOf({ ...submitting("active", "running"), events });
    assert.deepEqual([runningNotes(running).length, runningNotes(parked).length], [1, 0]);
    assert.deepEqual(messagesOf(parked), ["Save · Start recorded in an earlier attempt", "Compare · Skipped", "Employee · Done", "Save · Write parked"]);
    assert.deepEqual(messagesOf(running), [...messagesOf(parked).slice(0, -1), "Save · Running"]);
  });

  it("does not leave another unfinished substep of the parked step in progress", () => {
    const run: ServedRun = { ...submitting("active"), steps: [["ucpath", "active", { open: "active", save: "active", receipt: "pending" }]] };
    const [ucpath] = logsOf({ ...run, events: [["open", "active"], ["save", "active"]] }, [parkedWrite()]).timeline;
    assert.deepEqual([labelOf(ucpath), labelsOf(ucpath.substeps)], ["Parked", { open: "Partly recorded", save: "Parked", receipt: "Upcoming" }]);
  });

  it.each([
    { name: "a blocked run without a parked write", run: submitting("active"), sections: [] },
    { name: "an answered parked write", run: submitting("active"), sections: [parkedWrite({ answer })] },
    { name: "a resumed run", run: submitting("active", "running"), sections: [parkedWrite()] },
    { name: "a cancelled run", run: submitting("active", "cancelled"), sections: [parkedWrite()] },
  ])("shows no parked step for $name", ({ run, sections }) => {
    const logs = logsOf(run, sections);
    assert.deepEqual(logs.timeline, timelineOf(run));
    assert.ok(logs.timeline.every(stage => stage.state !== "parked" && stage.substeps.every(step => step.state !== "parked")));
    assert.ok(messagesOf(logs).every(message => !message.includes("Write parked")));
  });

  it("does not mark another step when the parked step is not in the timeline", () => {
    const [approve, terminations, ucpath] = timelineOf({ ...WITHOUT_SAVE, ended: true });
    assert.deepEqual(labelsOf([approve, terminations, ucpath]), { approve: "Partly recorded", terminations: "Done", ucpath: "Partly recorded" });
    const reopen = (stage: LogTimelineStage): LogTimelineStage => ({ ...stage, state: "active", statusLabel: "In progress" });
    const served = [reopen(approve), terminations, reopen(ucpath)];
    const shown = passedStages(served, servedDetail(WITHOUT_SAVE), PARKED_NATIVE.nodeId);
    assert.deepEqual(labelsOf(shown), { approve: "Partly recorded", terminations: "Done", ucpath: "In progress" });
  });

  it("refuses a parked write whose step is not in the timeline", () => {
    assert.throws(() => logsOf(WITHOUT_SAVE, [parkedWrite()]), { code: "LOGS_IDENTITY_REFUSED", message: "RUN_LOG_NODE_CATEGORY_MISSING" });
  });

  it.each([
    { name: "In progress", claim: { time: "09:31:00" } },
    { name: "Duo", claim: { time: "09:31:00", duoSystem: "UCPath" } },
  ])("shows $name on the parked step once the run is claimed again", ({ name, claim }) => {
    const { timeline } = logsOf(submitting("done"), [parkedWrite()]);
    assert.deepEqual(labelsOf(claimedLogView({ steps: [], timeline }, claim).timeline), { approve: "Partly recorded", terminations: "Done", ucpath: name, finalize: "Upcoming" });
  });

  it("heads a claimed run without logs with its first step and puts the Duo line in place of the running one", () => {
    const run = submitting("active", "running"), { steps, timeline } = logsOf({ ...run, events: [["save", "active"]] });
    assert.deepEqual(claimedLogView({ steps: [], timeline }, { time: "09:31:00" }).steps.map(step => [step.title, step.time, step.entries.length]), [["Approve", "09:31:00", 0]]);
    const waiting = claimedLogView({ steps, timeline }, { time: "09:31:00", duoSystem: "UCPath" });
    assert.equal(waiting.waitStepId, steps[0].id);
    assert.deepEqual(waiting.steps[0].entries.map(entry => entry.kind === "note" && entry.message), ["Approve the Duo push on your phone to sign in to UCPath."]);
  });

  it("shows Cancelling on the parked step once the run is being cancelled", () => {
    const { timeline } = logsOf(submitting("done"), [parkedWrite()]);
    assert.equal(labelOf(runStatusTimeline(timeline, "cancelling")[2]), "Cancelling");
  });
});
