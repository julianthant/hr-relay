import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { projectRunLogs } from "../../../src/dashboard/state/run-log-projection.js";
import { claimedLogView } from "../../../src/dashboard/surfaces/run-detail/logs/duo-wait-model.js";
import { LOG_TIMELINE_STYLES, pauseTimeline, runStatusTimeline, type LogTimelineStage, type LogTimelineSubstep } from "../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { RunDetailWireSchema, type RunDetailWire } from "../../../src/models/dashboard/run-detail.js";
import { AT, RUN, detail, longPage, nativeOf } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

type ServedState = NonNullable<RunDetailWire["timeline"]["steps"]>[number]["state"];
type ServedStep = readonly [key: string, state: ServedState, members: Readonly<Record<string, ServedState>>];
type ServedEvent = readonly [nodeId: string, state: ServedState, attempt?: number];
type ServedRun = Readonly<{ steps: readonly ServedStep[]; events: readonly ServedEvent[]; ended?: boolean; seconds?: Readonly<Record<string, number>> }>;

const ATTEMPT = 2;
const APPROVE: ServedStep = ["approve", "active", { compare: "skipped", approval: "pending", employee: "done" }];
const TERMINATIONS: ServedStep = ["terminations", "done", { pending: "done" }];
const UCPATH: ServedStep = ["ucpath", "active", { open: "active", save: "pending" }];
const APPROVED: readonly ServedEvent[] = [["compare", "skipped"], ["employee", "done"]];
const REACHED_UCPATH: readonly ServedEvent[] = [...APPROVED, ["pending", "done"], ["open", "active"]];

function servedDetail({ steps, events, ended = false, seconds = {} }: ServedRun) {
  const base = detail();
  const categoryOf = (nodeId: string) => steps.find(([, , members]) => Object.hasOwn(members, nodeId))?.[0];
  const served = events.map(([nodeId, state, attempt = ATTEMPT], index) => {
    const native = { ...nativeOf(RUN, index + 1, nodeId), attempt };
    return { native, categoryKey: categoryOf(nodeId), noteId: native.eventId, sequence: native.order, at: AT, label: nodeId, state,
      notRun: { state: "absent", reason: "not needed here" } };
  });
  return RunDetailWireSchema.parse({ ...base,
    header: { ...base.header, status: ended ? "failed" : "running", attempt: ATTEMPT },
    ...(ended ? { outcome: { state: "terminal", result: "failed", completedAt: AT } } : {}),
    timeline: { events: served.toReversed(), steps: steps.map(([key, state, members]) => ({ key, label: key, state,
      members: Object.entries(members).map(([nodeId, member]) => ({ nodeId, categoryKey: key, label: nodeId, state: member, durationSec: seconds[nodeId] })) })) } });
}

function timelineOf(run: ServedRun): readonly LogTimelineStage[] {
  const snapshot = { detail: servedDetail(run), logs: longPage(0), sections: [], unavailableEvidence: [] };
  return projectRunLogs(snapshot, { artifactUrl: id => id }).timeline;
}

const labelOf = ({ statusLabel, state }: LogTimelineSubstep) => statusLabel ?? LOG_TIMELINE_STYLES[state].label;
const labelsOf = (steps: readonly LogTimelineSubstep[]) => Object.fromEntries(steps.map(step => [step.id, labelOf(step)]));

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
      steps: [["approve", "active", { employee: "done", approval: "active" }], ["terminations", "active", { pending: "active" }], UCPATH], events: REACHED_UCPATH.slice(1),
      expected: { approve: "Partly recorded", terminations: "Not recorded", ucpath: "In progress" } },
    { name: "the current step stays in progress between two substeps",
      steps: [APPROVE, TERMINATIONS, ["ucpath", "active", { open: "done", save: "pending" }]], events: [...APPROVED, ["pending", "done"], ["open", "done"]],
      expected: { approve: "Partly recorded", terminations: "Done", ucpath: "In progress" } },
    { name: "a step that waits on child runs stays in progress on either side of the newest event",
      steps: [APPROVE, ["lookup", "active", { child: "pending" }], TERMINATIONS, ["filing", "active", { file: "pending" }]], events: [...APPROVED, ["pending", "done"]],
      expected: { approve: "Partly recorded", lookup: "In progress", terminations: "Done", filing: "In progress" } },
    { name: "a repeated step is the current step again",
      steps: [["check", "active", { read: "done", match: "pending" }], APPROVE, TERMINATIONS], events: [["read", "done"], ["pending", "done"], ["employee", "done"]],
      expected: { check: "Partly recorded", approve: "In progress", terminations: "Done" } },
    { name: "an event of an earlier attempt does not move the run",
      steps: [["check", "active", { read: "done", match: "pending" }], APPROVE, ["ucpath", "pending", { open: "pending" }]], events: [["read", "done"], ["employee", "done"], ["open", "done", 1]],
      expected: { check: "Partly recorded", approve: "In progress", ucpath: "Upcoming" } },
    { name: "waiting, failed and cancelled steps keep their state",
      steps: [["check", "blocked", { read: "blocked" }], ["match", "failed", { compared: "failed" }], ["roster", "cancelled", { row: "cancelled" }], APPROVE, UCPATH], events: [...APPROVED, ["open", "active"]],
      expected: { check: "Waiting", match: "Failed", roster: "Cancelled", approve: "Partly recorded", ucpath: "In progress" } },
  ] satisfies readonly (ServedRun & { name: string; expected: Record<string, string> })[])("$name", ({ steps, events, expected }) => {
    assert.deepEqual(labelsOf(timelineOf({ steps, events })), expected);
  });

  it.each([
    { name: "Paused", show: (timeline: readonly LogTimelineStage[]) => pauseTimeline(timeline, "paused") },
    { name: "Interrupted", show: (timeline: readonly LogTimelineStage[]) => runStatusTimeline(timeline, "interrupted", undefined) },
    { name: "Cancelling", show: (timeline: readonly LogTimelineStage[]) => runStatusTimeline(timeline, "cancelling", undefined) },
    { name: "Parked", show: (timeline: readonly LogTimelineStage[]) => runStatusTimeline(timeline, "blocked", "write-parked") },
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

  it("applies only while the run has not ended", () => {
    const run = { steps: [APPROVE, TERMINATIONS, UCPATH], events: REACHED_UCPATH };
    assert.deepEqual([false, true].map(ended => timelineOf({ ...run, ended })[0].state), ["unrecorded", "active"]);
  });
});
