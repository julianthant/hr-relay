// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { describe, it } from "vitest";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { useRunWiring } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { useDashboardDay } from "../../../src/dashboard/state/use-dashboard-day.js";
import { LogSample } from "../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import type { RunPanel } from "../../../src/models/dashboard/subscription.js";
import { WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { OTHER, RUN, clientFor, detail, page, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, bound, commandBindingFixture, openStore, refused, serveRows, unreadable } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring, mountedGateHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { serveRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";

const mount = mountRunWiring();
const prepareGate = mountedGateHarness(mount);
const servedRun = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
const readFailure = () => refused("DASHBOARD_READ_FAILED", true);
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
const shows = (text: string) => (document.body.textContent ?? "").includes(text);
const shownLogs = () => [alerts(), shows("Authoritative note 0")];
const REFRESH_FAILED = [["Couldn't refresh logs"], true];
const LOAD_FAILED = [["Couldn't load logs."], false];

const FINAL_REFUSALS = [
  ["an identity refusal", () => refused("LOGS_IDENTITY_REFUSED", false)],
  ["logs of another run", () => ({ state: "available" as const, detail: detail(), logs: page(OTHER), sections: [] })],
  ["a run that is gone", () => refused("TARGET_NOT_FOUND", false)],
] as const;

async function loadedLogs() {
  const h = commandBindingFixture();
  const { client } = unreadable();
  const rows = openStore();
  const binding: DashboardCommandBinding = { ...h.binding, authority: { ...h.binding.authority, dayState: { ...h.binding.authority.dayState, rows } } };
  const logs = (runId?: string) => bound(client, binding, selection(runId));
  const serve = (...panels: readonly (RunPanel | undefined)[]) => act(async () => {
    for (const panel of panels) await serveRows(rows, servedRun, RUN, panel);
  });
  const root = await mount(logs());
  const openRun = (runId: string) => act(async () => {
    rows.open(runId);
    root.render(logs(runId));
  });
  const closeLogs = () => act(async () => root.render(null));
  await serve(undefined);
  assert.deepEqual(shownLogs(), [[], true]);
  return { serve, openRun, closeLogs, openLogs: () => openRun(RUN) };
}

async function recovers({ serve }: Awaited<ReturnType<typeof loadedLogs>>) {
  await serve(undefined);
  assert.deepEqual(shownLogs(), [[], true]);
  await serve(readFailure());
  assert.deepEqual(shownLogs(), REFRESH_FAILED);
}

describe("logs kept after a failed refresh", () => {
  it.each(FINAL_REFUSALS)("hides the old logs after %s and a failure in one update", async (_name, final) => {
    const h = await loadedLogs();
    await h.serve(final(), readFailure());
    assert.deepEqual(shownLogs(), LOAD_FAILED);
    await recovers(h);
  });
  it.each(FINAL_REFUSALS)("hides the old logs after %s and a failure while Logs is closed", async (_name, final) => {
    const h = await loadedLogs();
    await h.closeLogs();
    await h.serve(final());
    await h.serve(readFailure());
    await h.openLogs();
    assert.deepEqual(shownLogs(), LOAD_FAILED);
    await recovers(h);
  });
  it.each(FINAL_REFUSALS)("hides the old logs after %s, another run and back", async (_name, final) => {
    const h = await loadedLogs();
    await h.serve(final());
    assert.equal(shows("Authoritative note 0"), false);
    await h.openRun(OTHER);
    await h.openRun(RUN);
    assert.deepEqual([shownLogs(), shows("Refreshing")], [[[], false], false]);
    await h.serve(readFailure());
    assert.deepEqual(shownLogs(), LOAD_FAILED);
    await recovers(h);
  });
  it("keeps the logs through failed refreshes, another run and back", async () => {
    const h = await loadedLogs();
    await h.serve(readFailure());
    assert.deepEqual(shownLogs(), REFRESH_FAILED);
    await h.openRun(OTHER);
    assert.deepEqual(shownLogs(), [[], false]);
    await h.openRun(RUN);
    assert.deepEqual([shownLogs(), shows("Refreshing")], [[[], true], true]);
    await h.serve(readFailure());
    assert.deepEqual(shownLogs(), REFRESH_FAILED);
  });
  it("hides refused logs after the day changes", async () => {
    const h = commandBindingFixture();
    const inputs: Parameters<DashboardClient["subscribeDay"]>[0][] = [];
    const client = { ...unreadable().client, subscribeDay: (input: Parameters<DashboardClient["subscribeDay"]>[0]) => {
      inputs.push(input);
      return { select: () => undefined, close: () => undefined };
    } } as DashboardClient;
    const { epoch } = h.binding.authority;
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe({ day }: { day: string }) {
      const dayState = useDashboardDay(day, epoch, h.binding.scope.actorId, RUN);
      current = useRunWiring(client, selection(), { ...h.binding, authority: { ...h.binding.authority, day, dayState } });
      return null;
    }
    const onDay = (day: string) => createElement(DashboardClientProvider, { client, children: createElement(Probe, { day }) });
    const serve = (panel?: RunPanel) => act(async () => {
      const rows = inputs.at(-1)?.rows;
      assert.ok(rows);
      await serveRunPanel(rows, servedRun, RUN, { panel });
    });
    const seen = () => [current?.state, current?.snapshot?.logs.rows?.length];
    const root = await mount(onDay("2026-08-03"));
    await serve();
    await serve(readFailure());
    assert.deepEqual(seen(), ["failed", 1]);
    await serve(refused("LOGS_IDENTITY_REFUSED", false));
    await act(async () => root.render(onDay("2026-08-04")));
    assert.equal(inputs.length, 2);
    assert.deepEqual(seen(), ["loading", undefined]);
    await serve(readFailure());
    assert.deepEqual(seen(), ["failed", undefined]);
  });
  it.each(["run", "attempt", "trace", "workflow", "operator"] as const)("keeps logs for the same run only, and never for another %s", async other => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const { rows } = h.binding.authority.dayState;
    const same = selection();
    const changed: Record<typeof other, LogSelection> = { run: selection(OTHER), operator: same,
      attempt: { ...same, row: { ...same.row, attempt: same.row.attempt + 1 } },
      trace: { ...same, row: { ...same.row, traceId: selection(OTHER).row.traceId } },
      workflow: { ...same, row: { ...same.row, workflowId: WorkflowIdSchema.parse("separations") } } };
    const nextBinding = other === "operator" ? { ...h.binding, scope: { ...h.binding.scope, actorId: "other-operator" } } : h.binding;
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe({ selected, binding }: { selected: LogSelection; binding: DashboardCommandBinding }) {
      current = useRunWiring(client, selected, binding);
      return null;
    }
    await serveRows(rows, servedRun, RUN);
    const root = await mount(createElement(Probe, { selected: same, binding: h.binding }));
    assert.equal(typeof current?.onDecision, "function");
    await act(() => serveRows(rows, client, RUN, readFailure()));
    assert.deepEqual([current?.state, current?.snapshot?.logs.rows?.length, current?.onDecision], ["failed", 1, undefined]);
    if (other === "run") await act(() => serveRows(rows, client, OTHER, readFailure()));
    await act(async () => root.render(createElement(Probe, { selected: changed[other], binding: nextBinding })));
    assert.deepEqual([current?.state, current?.snapshot], ["failed", undefined]);
  });
  it.each([
    ["pending", () => new Promise<never>(() => undefined), "Pending", 0],
    ["unclear", () => Promise.reject(new Error("reply lost")), "Not confirmed yet.", 1],
  ] as const)("marks old logs beside a %s answer", async (_name, executeCommand, text, replays) => {
    const { gate, selected, bind } = prepareGate("ONE_CLICK");
    const { client, binding, serve, panel } = bind({ executeCommand });
    const button = (label: string) => [...document.querySelectorAll("button")].filter(control => control.textContent === label);
    await serve();
    await mount(panel(selected));
    const [approve] = button(gate.decision!.options[0].label);
    assert.ok(approve);
    await act(async () => approve.click());
    const answered = () => [alerts(), shows(text), button("Replay exact decision").length];
    assert.deepEqual(answered(), [[], true, replays]);
    await act(() => serveRows(binding.authority.dayState.rows, client, RUN, readFailure()));
    assert.deepEqual(answered(), [["Couldn't refresh logs"], true, replays]);
  });
  it("reports a linked step as gone only from loaded logs, never from old ones", async () => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const { rows } = h.binding.authority.dayState;
    const linked = (initialStepId?: string) => createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { key: initialStepId, selection: selection(), initialStepId }) }) });
    await serveRows(rows, servedRun, RUN);
    const root = await mount(linked());
    await act(() => serveRows(rows, client, RUN, readFailure()));
    await act(async () => root.render(linked("later-failure")));
    assert.deepEqual(shownLogs(), REFRESH_FAILED);
    await act(() => serveRows(rows, servedRun, RUN));
    assert.deepEqual(shownLogs(), [["This run or step no longer exists."], false]);
  });
});
