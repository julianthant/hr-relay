// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps } from "react";
import { it } from "vitest";
import { useFailedRefresh } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-sample-model.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../../src/models/dashboard/projection.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { RUN, clientFor, detail, longPage, selection } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";
import { bound, commandBindingFixture, serveRows, unreadable } from "../../../../support/helpers/dashboard/run-wiring-logs-harness.js";

type Resource = Parameters<typeof useFailedRefresh>[1];

const mount = mountRunWiring();
const snapshot = {} as NonNullable<Resource["snapshot"]>;

function Probe({ runId, state }: { runId: string; state: Resource["state"] }) {
  return createElement("output", null, String(useFailedRefresh(runId, { state, snapshot })));
}

it("keeps saying a refresh failed until the next good read of the same run", async () => {
  const at = (runId: string, state: Resource["state"]) => createElement(Probe, { runId, state } satisfies ComponentProps<typeof Probe>);
  const root = await mount(at("first", "loading"));
  const said = [document.querySelector("output")?.textContent];
  for (const [runId, state] of [["first", "failed"], ["first", "loading"], ["first", "loaded"], ["first", "loading"], ["first", "failed"], ["second", "loading"], ["first", "loading"]] as const) {
    await act(async () => root.render(at(runId, state)));
    said.push(document.querySelector("output")?.textContent);
  }
  assert.deepEqual(said, ["false", "true", "true", "false", "false", "true", "false", "false"]);
});

it("shows a newer read again while the run is still ahead of it", async () => {
  const fresh = {} as NonNullable<Resource["snapshot"]>;
  const seen: boolean[] = [];
  function Fresh({ state, read }: { state: Resource["state"]; read: Resource["snapshot"] }) {
    seen.push(useFailedRefresh("first", { state, snapshot: read }));
    return null;
  }
  const root = await mount(createElement(Fresh, { state: "failed", read: snapshot }));
  await act(async () => root.render(createElement(Fresh, { state: "loading", read: snapshot })));
  assert.equal(seen.at(-1), true);
  await act(async () => root.render(createElement(Fresh, { state: "loading", read: fresh })));
  assert.equal(seen.at(-1), false);
});

type ServedState = "done" | "active" | "pending" | "blocked" | "cancelled";
type ServedStep = Readonly<{ label: string; state: ServedState; childWait?: true; children?: readonly ServedState[] }>;
type ServedRun = Readonly<{
  pause?: "running" | "pause-pending" | "paused";
  interrupt?: QueueSurfaceWire["interrupt"];
  status?: QueueSurfaceWire["status"];
  claimed?: true;
  steps: readonly ServedStep[];
}>;
type TimelineCase = ServedRun & Readonly<{ name: string; expected: string[] }>;

const READ: ServedStep = { label: "Read form", state: "done" };
const FILE: ServedStep = { label: "File form", state: "pending" };
const WAITING: ServedStep = { label: "Look up people", state: "active", childWait: true, children: ["done", "pending"] };
const RELEASED: ServedStep = { label: "Look up people", state: "pending" };
const PARTLY_DONE: ServedStep = { label: "Look up people", state: "active", children: ["done", "pending"] };
const SIGNERS: ServedStep = { label: "Check signers", state: "pending" };

async function openRun({ pause = "running", interrupt, status = "running", claimed, steps }: ServedRun): Promise<void> {
  const { row, workflowLabel } = selection();
  const selected = { workflowLabel, row: QueueSurfaceWireSchema.parse({ ...row, status, interrupt,
    endedAt: { state: "absent", reason: "The run has not ended" }, pauseControl: { state: pause, expectedVersion: 1 } }) };
  const base = detail(selected);
  const header = { ...base.header, ...(claimed === undefined ? {} : { claimed }) };
  const servedSteps = steps.map(({ label, state, childWait, children = [state] }, step) => ({ key: `step-${step}`, label, state, childWait,
    members: children.map((child, index) => ({ nodeId: `node-${step}-${index}`, categoryKey: `step-${step}`, label: `Part ${index + 1}`, state: child })) }));
  const served = RunDetailWireSchema.parse({ ...base, header, timeline: { events: [], steps: servedSteps } });
  const { binding } = commandBindingFixture();
  await serveRows(binding.authority.dayState.rows, clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: longPage(0) } : served), RUN);
  await mount(bound(unreadable().client, binding, selected));
}

async function timelineOf(run: ServedRun): Promise<(string | null)[]> {
  await openRun(run);
  return [...document.querySelectorAll('nav[aria-label="Run timeline"] [data-hover-label]')].map(step => step.getAttribute("aria-label"));
}

it.each([
  { name: "one child is done and one is pending", steps: [READ, WAITING, FILE],
    expected: ["Read form · Done", "Look up people · Paused", "File form · Upcoming"] },
  { name: "every child ended before the last step", steps: [READ, RELEASED],
    expected: ["Read form · Paused", "Look up people · Upcoming"] },
  { name: "every child of the first step ended", steps: [RELEASED, FILE],
    expected: ["Look up people · Upcoming", "File form · Upcoming"] },
] satisfies readonly TimelineCase[])("shows no step of a paused parent in progress when $name", async ({ steps, expected }) => {
  assert.deepEqual(await timelineOf({ pause: "paused", steps }), expected);
});

it.each([
  { name: "a running parent that waits for its children", steps: [READ, WAITING, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
  { name: "a parent claimed again after its children ended", claimed: true, steps: [READ, RELEASED, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
  { name: "a claimed run before its first event", claimed: true, steps: [RELEASED, FILE],
    expected: ["Look up people · In progress", "File form · Upcoming"] },
  { name: "a claimed run between two substeps", claimed: true, steps: [READ, PARTLY_DONE, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
  { name: "a run served without a claim while a substep is running", steps: [READ, { label: "Look up people", state: "active" }, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
  { name: "a run that pauses during a step", pause: "pause-pending", claimed: true, interrupt: { action: "pause", step: "cancel" },
    steps: [READ, { label: "Look up people", state: "active" }, FILE],
    expected: ["Read form · Done", "Look up people · This step will restart", "File form · Upcoming"] },
  { name: "a run that pauses between steps", pause: "pause-pending", claimed: true, interrupt: { action: "pause", step: "cancel" },
    steps: [READ, RELEASED, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
] satisfies readonly TimelineCase[])("keeps the current step of $name", async ({ expected, ...run }) => {
  assert.deepEqual(await timelineOf(run), expected);
});

it.each([
  { name: "a parent that waits on retries in two steps", steps: [READ, RELEASED, SIGNERS, FILE],
    expected: ["Read form · Done", "Look up people · Upcoming", "Check signers · Upcoming", "File form · Upcoming"] },
  { name: "a parent that waits on retries in two partly finished steps",
    steps: [PARTLY_DONE, { ...SIGNERS, state: "active", children: ["done", "pending"] }, FILE],
    expected: ["Look up people · Partly recorded", "Check signers · Upcoming", "File form · Upcoming"] },
  { name: "a ready parent before a worker claims it again", steps: [READ, { label: "Look up people", state: "done" }, FILE],
    expected: ["Read form · Done", "Look up people · Done", "File form · Upcoming"] },
  { name: "a queued run with a partly finished step", status: "queued", steps: [READ, PARTLY_DONE, FILE],
    expected: ["Read form · Done", "Look up people · Upcoming", "File form · Upcoming"] },
] satisfies readonly TimelineCase[])("shows no step in progress for $name", async ({ expected, ...run }) => {
  assert.deepEqual(await timelineOf(run), expected);
});

it.each([
  { name: "a run that has not started", status: "queued", steps: [RELEASED, FILE],
    expected: ["Look up people · Upcoming", "File form · Upcoming"] },
  { name: "a run that waits for a review", status: "awaiting-approval", steps: [READ, { label: "Review", state: "blocked" }, FILE],
    expected: ["Read form · Done", "Review · Waiting", "File form · Upcoming"] },
  { name: "a run that waits on a blocked child", status: "blocked",
    steps: [READ, { label: "Look up people", state: "blocked", childWait: true, children: ["done", "pending"] }, FILE],
    expected: ["Read form · Done", "Look up people · Waiting", "File form · Upcoming"] },
  { name: "a claimed run that is cancelling during a step", status: "cancelling", claimed: true,
    steps: [READ, { label: "Look up people", state: "active" }, FILE],
    expected: ["Read form · Done", "Look up people · Cancelling", "File form · Upcoming"] },
  { name: "a claimed run that is cancelling between steps", status: "cancelling", claimed: true, steps: [READ, RELEASED, FILE],
    expected: ["Read form · Done", "Look up people · Upcoming", "File form · Upcoming"] },
  { name: "a cancelled run", status: "cancelled", steps: [READ, { label: "Look up people", state: "cancelled" }, FILE],
    expected: ["Read form · Done", "Look up people · Cancelled", "File form · Upcoming"] },
] satisfies readonly TimelineCase[])("keeps the served steps of $name", async ({ expected, ...run }) => {
  assert.deepEqual(await timelineOf(run), expected);
});

it.each([
  { name: "names the first step once a worker claims the run", claimed: true, expected: /Look up people/u },
  { name: "stays empty while no worker holds the run", claimed: undefined, expected: /No actions yet/u },
] as const)("a log without entries $name", async ({ claimed, expected }) => {
  await openRun({ claimed, steps: [RELEASED, FILE] });
  assert.match(document.querySelector('[aria-label="Run logs"]')?.textContent ?? "", expected);
});
