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
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import { NotePageSchema } from "../../../src/models/dashboard/run-detail.js";
import { DashboardStreamEnvelopeSchema, type RunPanel } from "../../../src/models/dashboard/subscription.js";
import { CommandResultSchema, DashboardCommandRequestSchema, type CommandResult, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import { WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { OTHER, RUN, clientFor, detail, nativeOf, page, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, bound, commandBindingFixture, openStore, refused, serveRows, unreadable } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring, mountedGateHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { panelLogs, serveRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { spokenText } from "../../support/helpers/dashboard/spoken-text.js";

const mount = mountRunWiring();
const prepareGate = mountedGateHarness(mount);
const servedRun = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
const readFailure = () => refused("DASHBOARD_READ_FAILED", true);
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
function shows(text: string): boolean | "covered" {
  const covered = [...document.querySelectorAll(".invisible.col-start-1")].map(layer => spokenText(layer));
  const whole = spokenText(document.body);
  if (!whole.includes(text)) return false;
  return covered.reduce((rest, layer) => rest.replace(layer, ""), whole).includes(text) || "covered";
}
const failures = () => [readFailure(), readFailure()];
const shownLogs = () => [alerts(), shows("Authoritative note 0")];
const REFRESH_FAILED = [["Could not load logs"], "covered"];
const LOAD_FAILED = [["Could not load logs"], false];

const FINAL_REFUSALS = [
  ["an identity refusal", () => refused("LOGS_IDENTITY_REFUSED", false)],
  ["logs of another run", () => ({ state: "available" as const, detail: detail(), logs: panelLogs(page(OTHER)), sections: [] })],
  ["a run that is gone", () => refused("TARGET_NOT_FOUND", false)],
] as const;

const rowAt = (runId = RUN, ahead = 0): LogSelection => {
  const { row, ...rest } = selection(runId);
  return { ...rest, row: { ...row, rowRevision: RowRevisionSchema.parse(row.rowRevision + ahead) } };
};
const secondPanel = (): RunPanel => ({ state: "available", detail: detail(rowAt(RUN, 1)), sections: [],
  logs: panelLogs(NotePageSchema.parse(JSON.parse(JSON.stringify(page()).replaceAll("Authoritative note 0", "Second read")))) });
const openPanel = (): RunPanel => ({ state: "available", detail: detail(), logs: panelLogs(page()), logsPosition: 1, sections: [] });

function runNotes(spanPath: string | undefined) {
  const [note] = page(RUN, 1).notes;
  const update = DashboardStreamEnvelopeSchema.parse({ type: "run-notes", runId: RUN, projectionGeneration: 1, notes: [{ ...note, native: { ...note.native, spanPath } }] });
  assert.ok(update.type === "run-notes");
  return update;
}

async function loadedLogs() {
  const h = commandBindingFixture();
  const { client } = unreadable();
  const rows = openStore();
  const binding: DashboardCommandBinding = { ...h.binding, authority: { ...h.binding.authority, dayState: { ...h.binding.authority.dayState, rows } } };
  const logs = (runId?: string, ahead?: number) => bound(client, binding, rowAt(runId, ahead));
  const serve = (...panels: readonly (RunPanel | undefined)[]) => act(async () => {
    for (const panel of panels) await serveRows(rows, servedRun, RUN, panel);
  });
  const root = await mount(logs());
  const openRun = (runId: string) => act(async () => {
    rows.open(runId);
    root.render(logs(runId));
  });
  const update = (change: () => void, ahead = 0) => act(async () => {
    change();
    root.render(logs(RUN, ahead));
  });
  const closeLogs = () => act(async () => root.render(null));
  await serve(undefined);
  assert.deepEqual(shownLogs(), [[], true]);
  return { rows, serve, update, openRun, closeLogs, openLogs: () => openRun(RUN) };
}

async function recovers({ serve }: Awaited<ReturnType<typeof loadedLogs>>) {
  await serve(undefined);
  assert.deepEqual(shownLogs(), [[], true]);
  await serve(...failures());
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
  it.each(FINAL_REFUSALS)("hides a good read nobody has seen after %s", async (_name, final) => {
    const h = await loadedLogs();
    await h.closeLogs();
    await h.serve(secondPanel());
    await h.serve(final());
    await h.serve(readFailure());
    await h.openLogs();
    assert.deepEqual([shownLogs(), shows("Second read")], [LOAD_FAILED, false]);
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
    await h.openRun(OTHER);
    assert.deepEqual(shownLogs(), [[], false]);
    await h.openRun(RUN);
    assert.deepEqual([shownLogs(), shows("Refreshing")], [[[], true], true]);
    await h.serve(...failures());
    assert.deepEqual(shownLogs(), REFRESH_FAILED);
    await h.openRun(OTHER);
    await h.openRun(RUN);
    assert.deepEqual([shownLogs(), shows("Refreshing")], [REFRESH_FAILED, false]);
    await h.serve(readFailure());
    assert.deepEqual(shownLogs(), REFRESH_FAILED);
    await h.serve(undefined, readFailure());
    assert.deepEqual(shownLogs(), [[], true]);
  });
  it.each(["while Logs is closed", "in one update"])("keeps the good read after a refusal, never the logs before it, %s", async when => {
    const h = await loadedLogs();
    const both = () => {
      void serveRows(h.rows, servedRun, RUN, refused("LOGS_IDENTITY_REFUSED", false));
      void serveRows(h.rows, servedRun, RUN, secondPanel());
    };
    if (when === "while Logs is closed") {
      await h.closeLogs();
      await act(async () => both());
      await h.update(() => undefined, 2);
    } else await h.update(both, 2);
    assert.deepEqual([shownLogs(), shows("Second read"), shows("Refreshing")], [[[], false], true, true]);
    await h.serve(...failures());
    assert.deepEqual([shownLogs(), shows("Second read")], [[["Could not load logs"], false], "covered"]);
  });
  it.each([
    ["shown", "a note that fails the check", undefined, LOAD_FAILED],
    ["in one update", "a note that fails the check", undefined, LOAD_FAILED],
    ["while Logs is closed", "a note that fails the check", undefined, LOAD_FAILED],
    ["shown", "a good note", "first/span", REFRESH_FAILED],
    ["in one update", "a good note", "first/span", REFRESH_FAILED],
    ["while Logs is closed", "a good note", "first/span", REFRESH_FAILED],
  ] as const)("checks the logs a new note makes, %s, for %s, before a failure", async (when, _note, spanPath, expected) => {
    const h = await loadedLogs();
    await h.serve(openPanel());
    await h.serve(...failures());
    assert.deepEqual(shownLogs(), REFRESH_FAILED);
    await h.serve(openPanel());
    const note = () => h.rows.applyRunNotes(runNotes(spanPath));
    const failure = () => { for (const failed of failures()) void serveRows(h.rows, servedRun, RUN, failed); };
    if (when === "while Logs is closed") await h.closeLogs();
    if (when === "in one update") {
      await h.update(() => {
        note();
        failure();
      });
    } else {
      await act(async () => note());
      if (when === "shown") assert.deepEqual(shownLogs(), spanPath === undefined ? [["These logs don't match this run."], false] : [[], true]);
      await act(async () => failure());
    }
    await h.openLogs();
    assert.deepEqual([shownLogs(), shows("Authoritative note 1")], [expected, spanPath !== undefined && "covered"]);
  });
  it("stays loaded through every good note, and keeps them all after a failure", async () => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const rows = openStore();
    const binding: DashboardCommandBinding = { ...h.binding, authority: { ...h.binding.authority, dayState: { ...h.binding.authority.dayState, rows } } };
    const states: string[] = [];
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe() {
      current = useRunWiring(client, selection(), binding);
      states.push(current.state);
      return null;
    }
    await serveRows(rows, client, RUN, openPanel());
    await mount(createElement(Probe));
    for (const order of [2, 3, 4]) {
      const [note] = page(RUN, 1).notes;
      const noteId = `00000000-0000-4000-8000-${String(order).padStart(12, "9")}`;
      const update = DashboardStreamEnvelopeSchema.parse({ type: "run-notes", runId: RUN, projectionGeneration: 1, notes: [{ ...note, noteId, native: nativeOf(RUN, order) }] });
      assert.ok(update.type === "run-notes");
      await act(async () => rows.applyRunNotes(update));
    }
    assert.deepEqual([...new Set(states)], ["loaded"]);
    assert.equal(current?.snapshot?.logs.rows?.length, 4);
    for (const failed of failures()) await act(() => serveRows(rows, client, RUN, failed));
    assert.deepEqual([current?.state, current?.snapshot?.logs.rows?.length], ["failed", 4]);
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
      const dayState = useDashboardDay(day, epoch, h.binding.scope.actorId, { run: RUN });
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
    for (const failed of failures()) await serve(failed);
    assert.deepEqual(seen(), ["failed", 1]);
    await serve(refused("LOGS_IDENTITY_REFUSED", false));
    await act(async () => root.render(onDay("2026-08-04")));
    assert.equal(inputs.length, 2);
    assert.deepEqual(seen(), ["loading", undefined]);
    await serve(readFailure());
    assert.deepEqual(seen(), ["failed", undefined]);
    await serve();
    for (const failed of failures()) await serve(failed);
    await act(async () => root.render(onDay("2026-08-05")));
    assert.deepEqual(seen(), ["failed", 1]);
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
    for (const failed of failures()) await act(() => serveRows(rows, client, RUN, failed));
    assert.deepEqual([current?.state, current?.snapshot?.logs.rows?.length, current?.onDecision], ["failed", 1, undefined]);
    if (other === "run") await act(() => serveRows(rows, client, OTHER, readFailure()));
    await act(async () => root.render(createElement(Probe, { selected: changed[other], binding: nextBinding })));
    assert.deepEqual([current?.state, current?.snapshot], ["failed", undefined]);
  });
  it.each([
    ["pending", () => new Promise<never>(() => undefined), "Pending", 0],
    ["unclear", () => Promise.reject(new Error("reply lost")), "Answer not confirmed yet", 1],
  ] as const)("says the logs did not load beside a %s answer", async (_name, executeCommand, text, replays) => {
    const { gate, selected, bind } = prepareGate("ONE_CLICK");
    const { client, binding, serve, panel } = bind({ executeCommand });
    const button = (label: string) => [...document.querySelectorAll("button")].filter(control => (control.getAttribute("aria-label") ?? control.textContent) === label);
    await serve();
    await mount(panel(selected));
    const [approve] = button(gate.decision!.options[0].label);
    assert.ok(approve);
    await act(async () => approve.click());
    const answered = () => [alerts(), shows(text), button("Send the same answer again").length];
    assert.deepEqual(answered(), [[], true, replays]);
    for (const failed of failures()) await act(() => serveRows(binding.authority.dayState.rows, client, RUN, failed));
    assert.deepEqual(answered(), [["Could not load logs"], text === "Pending" ? "covered" : true, replays]);
  });
  it("holds an unclear answer once, above the log lines, and keeps it when the logs cannot be read", async () => {
    const { gate, selected, bind } = prepareGate("ONE_CLICK");
    const sent: unknown[] = [];
    const { client, binding, serve, panel } = bind({ executeCommand: envelope => {
      sent.push(envelope);
      return Promise.reject(new Error("reply lost"));
    } });
    const row = () => document.querySelector("[data-log-notices]");
    const said = () => [row()?.textContent, row()?.querySelector("button")?.dataset.hoverLabel, spokenText(document.body).split("Answer not confirmed yet").length - 1,
      document.querySelectorAll("[aria-label='Run logs'] [role=status]").length];
    await serve();
    await mount(panel(selected));
    assert.ok(row() === null);
    const approve = [...document.querySelectorAll("button")].find(control => control.textContent === gate.decision!.options[0].label);
    assert.ok(approve);
    await act(async () => approve.click());
    assert.deepEqual(said(), ["Answer not confirmed yet", "Send the same answer again", 1, 0]);
    assert.deepEqual([row()?.matches("nav[aria-label='Run timeline'] + div + [data-log-notices]"), row()?.previousElementSibling?.querySelectorAll("fieldset input[type='radio']").length], [true, 2]);
    assert.ok(row()?.nextElementSibling?.querySelector("[aria-label='Run logs']"));
    const answer = row()?.firstElementChild;
    for (const failed of failures()) await act(() => serveRows(binding.authority.dayState.rows, client, RUN, failed));
    assert.deepEqual(said(), ["Answer not confirmed yet", "Send the same answer again", 1, 0]);
    assert.equal(row()?.nextElementSibling?.textContent, "Could not load logs");
    assert.ok(row()?.firstElementChild === answer);
    const replay = row()?.querySelector("button");
    assert.ok(replay);
    await act(async () => replay.click());
    assert.deepEqual(sent, [sent[0], sent[0]]);
  });
  it("holds the row at Pending without a button until a replay has a result, also after leaving the run", async () => {
    const { gate, selected, bind } = prepareGate("ONE_CLICK");
    const sends: { envelope: DashboardCommandRequest; resolve: (reply: CommandResult) => void; reject: (cause: Error) => void }[] = [];
    const { binding, serve, panel } = bind({ executeCommand: envelope => new Promise((resolve, reject) => {
      sends.push({ envelope: DashboardCommandRequestSchema.parse(envelope), resolve, reject });
    }) });
    const row = () => document.querySelector("[data-log-notices]");
    const said = () => [row()?.textContent, row()?.querySelectorAll("button").length, spokenText(document.body).split("Pending").length - 1,
      sends.length, new Set(sends.map(send => JSON.stringify(send.envelope))).size];
    const press = async (label: string) => {
      const button = [...document.querySelectorAll("button")].find(control => (control.getAttribute("aria-label") ?? control.textContent) === label);
      assert.ok(button);
      await act(async () => button.click());
    };
    await serve();
    const root = await mount(panel(selected));
    await press(gate.decision!.options[0].label);
    assert.ok(row() === null);
    await act(async () => sends[0].reject(new Error("reply lost")));
    const kept = row();
    await press("Send the same answer again");
    assert.deepEqual(said(), ["Pending", 0, 1, 2, 1]);
    assert.ok(row() === kept);
    await act(async () => sends[1].reject(new Error("reply lost")));
    assert.deepEqual(said(), ["Answer not confirmed yet", 1, 0, 2, 1]);
    assert.ok(row() === kept);
    await press("Send the same answer again");
    await act(async () => root.render(panel(selected, binding, "opened again")));
    assert.deepEqual(said(), ["Pending", 0, 1, 3, 1]);
    const { envelope: { commandId }, resolve } = sends[2];
    await act(async () => resolve(CommandResultSchema.parse({ state: "rejected", commandId, code: "policy-refused", message: "Refused" })));
    await act(async () => root.render(panel(selected, binding, "opened again")));
    assert.ok(row() === null);
  });
  it("never calls a run empty while its logs could not be read", async () => {
    const h = commandBindingFixture();
    const { rows } = h.binding.authority.dayState;
    const emptyRun = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: { ...page(), rows: [], notes: [] } } : detail());
    const empty = () => [alerts(), shows("No actions yet")];
    await serveRows(rows, emptyRun, RUN);
    await mount(bound(emptyRun, h.binding, selection()));
    assert.deepEqual(empty(), [[], true]);
    for (const failed of failures()) await act(() => serveRows(rows, emptyRun, RUN, failed));
    assert.deepEqual(empty(), [["Could not load logs"], "covered"]);
    await act(() => serveRows(rows, emptyRun, RUN));
    assert.deepEqual(empty(), [[], true]);
  });
  it("announces a failed refresh once, keeps the reading position and leaves the header alone", async () => {
    const h = await loadedLogs();
    const logs = document.querySelector("[aria-label='Run logs']");
    assert.ok(logs);
    logs.scrollTop = 120;
    const header = document.querySelector("header")?.textContent;
    await h.serve(...failures());
    const [alert] = document.querySelectorAll('[role="alert"]');
    await h.serve(readFailure());
    assert.deepEqual([...document.querySelectorAll('[role="alert"]')].map(shown => shown === alert), [true]);
    assert.ok(alert.closest("[data-log-cover]"));
    assert.equal(document.querySelector("header")?.textContent, header);
    assert.ok(document.querySelector("[aria-label='Run logs']") === logs);
    assert.equal(logs.scrollTop, 120);
    await h.serve(undefined);
    assert.ok(document.querySelector("[data-log-cover]") === null);
    assert.equal(logs.scrollTop, 120);
  });
  it("reports a linked step as gone only from loaded logs, never from old ones", async () => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const { rows } = h.binding.authority.dayState;
    const linked = (initialStepId?: string) => createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { key: initialStepId, selection: selection(), initialStepId }) }) });
    await serveRows(rows, servedRun, RUN);
    const root = await mount(linked());
    for (const failed of failures()) await act(() => serveRows(rows, client, RUN, failed));
    await act(async () => root.render(linked("later-failure")));
    assert.deepEqual(shownLogs(), REFRESH_FAILED);
    await act(() => serveRows(rows, servedRun, RUN));
    assert.deepEqual(shownLogs(), [["This run or step no longer exists."], false]);
  });
});
