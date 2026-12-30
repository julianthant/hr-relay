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

type ServedStep = Readonly<{ label: string; state: "done" | "active" | "pending"; childWait?: true; children?: readonly ("done" | "pending")[] }>;
type ParentRun = Readonly<{ pause: "running" | "pause-pending" | "paused"; interrupt?: QueueSurfaceWire["interrupt"]; steps: readonly ServedStep[] }>;

const READ: ServedStep = { label: "Read form", state: "done" };
const FILE: ServedStep = { label: "File form", state: "pending" };
const WAITING: ServedStep = { label: "Look up people", state: "active", childWait: true, children: ["done", "pending"] };
const RELEASED: ServedStep = { label: "Look up people", state: "pending" };

async function timelineOf({ pause, interrupt, steps }: ParentRun): Promise<(string | null)[]> {
  const { row, workflowLabel } = selection();
  const selected = { workflowLabel, row: QueueSurfaceWireSchema.parse({ ...row, status: "running", interrupt,
    endedAt: { state: "absent", reason: "The run has not ended" }, pauseControl: { state: pause, expectedVersion: 1 } }) };
  const served = RunDetailWireSchema.parse({ ...detail(selected), timeline: { events: [], steps: steps.map(({ label, state, childWait, children = [state] }, step) => ({
    key: `step-${step}`, label, state, childWait,
    members: children.map((child, index) => ({ nodeId: `node-${step}-${index}`, categoryKey: `step-${step}`, label: `Part ${index + 1}`, state: child })) })) } });
  const { binding } = commandBindingFixture();
  await serveRows(binding.authority.dayState.rows, clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: longPage(0) } : served), RUN);
  await mount(bound(unreadable().client, binding, selected));
  return [...document.querySelectorAll('nav[aria-label="Run timeline"] [data-hover-label]')].map(step => step.getAttribute("aria-label"));
}

it.each([
  { name: "one child is done and one is pending", steps: [READ, WAITING, FILE],
    expected: ["Read form · Done", "Look up people · Paused", "File form · Upcoming"] },
  { name: "every child ended before the last step", steps: [READ, RELEASED],
    expected: ["Read form · Paused", "Look up people · Upcoming"] },
  { name: "every child of the first step ended", steps: [RELEASED, FILE],
    expected: ["Look up people · Upcoming", "File form · Upcoming"] },
] satisfies readonly (Pick<ParentRun, "steps"> & { name: string; expected: string[] })[])("shows no step of a paused parent in progress when $name", async ({ steps, expected }) => {
  assert.deepEqual(await timelineOf({ pause: "paused", steps }), expected);
});

it.each([
  { name: "a running parent that waits for its children", pause: "running", steps: [READ, WAITING, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
  { name: "a running parent whose children ended", pause: "running", steps: [READ, RELEASED, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
  { name: "a run that pauses during a step", pause: "pause-pending", interrupt: { action: "pause", step: "cancel" },
    steps: [READ, { label: "Look up people", state: "active" }, FILE],
    expected: ["Read form · Done", "Look up people · This step will restart", "File form · Upcoming"] },
  { name: "a run that pauses between steps", pause: "pause-pending", interrupt: { action: "pause", step: "cancel" }, steps: [READ, RELEASED, FILE],
    expected: ["Read form · Done", "Look up people · In progress", "File form · Upcoming"] },
] satisfies readonly (ParentRun & { name: string; expected: string[] })[])("keeps the current step of $name", async ({ expected, ...run }) => {
  assert.deepEqual(await timelineOf(run), expected);
});
