import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { projectRunLogs } from "../../../src/dashboard/state/run-log-projection.js";
import { claimedLogView } from "../../../src/dashboard/surfaces/run-detail/logs/duo-wait-model.js";
import { LOG_TIMELINE_STYLES, pauseTimeline, runStatusTimeline, type LogTimelineStage, type LogTimelineSubstep } from "../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { RunDetailWireSchema, type RunDetailWire } from "../../../src/models/dashboard/run-detail.js";
import { projectRunTimeline } from "../../../src/workflow-kit/workflow-definition.js";
import { AT, RUN, detail, longPage, nativeOf } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";

type ServedState = NonNullable<RunDetailWire["timeline"]["steps"]>[number]["state"];
type ServedStep = readonly [key: string, state: ServedState, members: Readonly<Record<string, ServedState>>];
type ServedEvent = readonly [nodeId: string, state: ServedState, attempt?: number];
type ServedRun = Readonly<{ steps: readonly ServedStep[]; events: readonly ServedEvent[]; childWait?: string; ended?: boolean; seconds?: Readonly<Record<string, number>> }>;

const ATTEMPT = 2;
const APPROVE: ServedStep = ["approve", "active", { compare: "skipped", approval: "pending", employee: "done" }];
const TERMINATIONS: ServedStep = ["terminations", "done", { pending: "done" }];
const UCPATH: ServedStep = ["ucpath", "active", { open: "active", save: "pending" }];
const APPROVED: readonly ServedEvent[] = [["compare", "skipped"], ["employee", "done"]];
const REACHED_UCPATH: readonly ServedEvent[] = [...APPROVED, ["pending", "done"], ["open", "active"]];

function servedDetail({ steps, events, childWait, ended = false, seconds = {} }: ServedRun) {
  const base = detail();
  const live = steps.some(([key, state]) => key === childWait && state === "blocked") ? "blocked" : "running";
  const categoryOf = (nodeId: string) => steps.find(([, , members]) => Object.hasOwn(members, nodeId))?.[0];
  const served = events.map(([nodeId, state, attempt = ATTEMPT], index) => {
    const native = { ...nativeOf(RUN, index + 1, nodeId), attempt };
    return { native, categoryKey: categoryOf(nodeId), noteId: native.eventId, sequence: native.order, at: AT, label: nodeId, state,
      notRun: { state: "absent", reason: "not needed here" } };
  });
  return RunDetailWireSchema.parse({ ...base,
    header: { ...base.header, status: ended ? "failed" : live, attempt: ATTEMPT },
    ...(ended ? { outcome: { state: "terminal", result: "failed", completedAt: AT } } : {}),
    timeline: { events: served.toReversed(), steps: steps.map(([key, state, members]) => ({ key, label: key, state,
      ...(key === childWait ? { childWait: true } : {}),
      members: Object.entries(members).map(([nodeId, member]) => ({ nodeId, categoryKey: key, label: nodeId, state: member, durationSec: seconds[nodeId],
        ...(member === "replayed" ? { replayedFrom: { attempt: 1 } } : {}) })) })) } });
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

  it("shows Duo on one step before the attempt records an event", () => {
    const timeline = timelineOf({ steps: [["check", "active", { read: "replayed", match: "pending" }], ["ucpath", "active", { open: "replayed", save: "pending" }]], events: [] });
    const shown = claimedLogView({ steps: [], timeline }, { time: "09:31:00", duoSystem: "UCPath" }).timeline;
    assert.deepEqual(labelsOf(shown), { check: "Partly recorded", ucpath: "Duo" });
    assert.deepEqual(shown.map(({ substeps }) => labelsOf(substeps)), [{ read: "Done", match: "Not recorded" }, { open: "Done", save: "Upcoming" }]);
  });

  it("applies only while the run has not ended", () => {
    const run = { steps: [APPROVE, TERMINATIONS, UCPATH], events: REACHED_UCPATH };
    assert.deepEqual([false, true].map(ended => timelineOf({ ...run, ended })[0].state), ["unrecorded", "active"]);
  });
});
