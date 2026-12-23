// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { describe, it } from "vitest";
import { useRunWiring } from "../../../src/dashboard/state/run-wiring-adapter.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import { DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { LogSample } from "../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { OTHER, RUN, clientFor, detail, page, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, bound, commandBindingFixture, openStore, refused, serveRows, unreadable } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring, mountedGateHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";

const mount = mountRunWiring();
const prepareGate = mountedGateHarness(mount);
const servedRun = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
const shownLogs = () => [alerts(), (document.body.textContent ?? "").includes("Authoritative note 0")];
const readFailure = () => refused("DASHBOARD_READ_FAILED", true);

describe("served Logs wiring", () => {
  it("takes the panel from the store under StrictMode without any client read", async () => {
    const h = commandBindingFixture();
    const served = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
    await serveRows(h.binding.authority.dayState.rows, served, RUN);
    const { client, reads } = unreadable();
    await mount(createElement(StrictMode, null, bound(client, h.binding, selection())));
    assert.match(document.body.textContent ?? "", /Authoritative note 0/);
    assert.deepEqual(reads, []);
  });
  it("stays loading, never failed or empty, while the store holds no panel for the run", async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    const root = await mount(bound(client, h.binding, selection()));
    const text = document.body.textContent ?? "";
    assert.doesNotMatch(text, /Couldn't load logs|No actions yet|Approve match|Reading the employment record/);
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe({ activeBinding }: { activeBinding: DashboardCommandBinding | undefined }) { current = useRunWiring(client, selection(), activeBinding); return null; }
    await act(async () => root.render(createElement(Probe, { activeBinding: h.binding })));
    assert.equal(current?.state, "loading"); assert.equal(current?.snapshot, undefined);
    await act(async () => root.render(createElement(Probe, { activeBinding: undefined })));
    assert.equal(current?.state, "loading"); assert.deepEqual(reads, []);
  });
  it("shows a retryable refused panel as a failed read without turning it into a mock or a verified empty result", async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    await serveRows(h.binding.authority.dayState.rows, client, RUN, refused("DASHBOARD_READ_FAILED", true));
    await mount(bound(client, h.binding, selection()));
    const text = document.body.textContent ?? "";
    assert.ok(text.includes("Couldn't load logs."));
    assert.doesNotMatch(text, /private native mismatch|unclassified failure/);
    assert.doesNotMatch(text, /No actions yet|Approve match|Reading the employment record/);
    assert.deepEqual(reads, []);
  });
  for (const replacement of ["day", "epoch", "day-request", "scope"] as const) it(`follows the replacing authority's store after ${replacement} authority replacement`, async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    const served = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
    const binding: DashboardCommandBinding = { ...h.binding, scope: { ...h.binding.scope, client },
      authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client } } };
    await serveRows(binding.authority.dayState.rows, served, RUN);
    const selected = selection();
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe({ activeBinding }: { activeBinding: DashboardCommandBinding }) { current = useRunWiring(client, selected, activeBinding); return null; }
    const root = await mount(createElement(Probe, { activeBinding: binding }));
    assert.equal(current?.state, "loaded");
    const rows = openStore();
    const next: DashboardCommandBinding = { ...binding,
      scope: replacement === "scope" ? { ...binding.scope, actorId: "other-operator" } : binding.scope,
      authority: { ...binding.authority, day: replacement === "day" ? "2026-08-04" : binding.authority.day,
        epoch: replacement === "epoch" ? { ...binding.authority.epoch } : binding.authority.epoch,
        dayState: { ...binding.authority.dayState, rows, ...(replacement === "day-request" ? { request: {} } : {}) } } };
    await act(async () => root.render(createElement(Probe, { activeBinding: next })));
    if (replacement === "epoch" || replacement === "scope") { assert.equal(current?.state, "loading"); assert.equal(current?.snapshot, undefined); }
    await serveRows(rows, served, RUN);
    assert.equal(current?.state, "loaded"); assert.equal(current?.snapshot?.detail.runId, RUN);
    assert.deepEqual(reads, []);
  });
  it("shows only the selected run's panel across A to B to A, and a newer streamed panel replaces the old one", async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    const rows = h.binding.authority.dayState.rows;
    const serving = (empty: boolean) => clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: empty ? { ...page(), rows: [], notes: [] } : page() } : detail());
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe({ selected }: { selected: LogSelection }) { current = useRunWiring(client, selected, h.binding); return null; }
    const a = selection(), b = selection(OTHER);
    const shownRows = () => current?.snapshot?.logs.rows?.length;
    await serveRows(rows, serving(false), RUN);
    const root = await mount(createElement(Probe, { selected: a }));
    assert.equal(current?.state, "loaded"); assert.equal(shownRows(), 1);
    await act(async () => root.render(createElement(Probe, { selected: b })));
    assert.equal(current?.state, "loading"); assert.equal(current?.snapshot, undefined);
    await act(async () => root.render(createElement(Probe, { selected: a })));
    assert.equal(current?.state, "loaded"); assert.equal(shownRows(), 1);
    await serveRows(rows, serving(true), RUN);
    assert.equal(current?.state, "loaded"); assert.equal(shownRows(), 0);
    assert.deepEqual(reads, []);
  });
  it("shows a panel read after the row and refreshes nothing, but keeps a panel behind the row loading", async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    let refreshed = 0;
    const binding: DashboardCommandBinding = { ...h.binding, authority: { ...h.binding.authority, dayState: { ...h.binding.authority.dayState, refresh: () => { refreshed++; } } } };
    const rowAt = (revision: number): LogSelection => ({ ...selection(), row: { ...selection().row, rowRevision: RowRevisionSchema.parse(revision) } });
    const panelAt = (revision: number) => clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : { ...detail(rowAt(revision)), rowRevision: revision });
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe({ selected }: { selected: LogSelection }) { current = useRunWiring(client, selected, binding); return null; }
    await serveRows(binding.authority.dayState.rows, panelAt(4), RUN);
    const root = await mount(createElement(Probe, { selected: rowAt(3) }));
    assert.equal(current?.state, "loaded"); assert.equal(current?.snapshot?.detail.rowRevision, 4);
    await act(async () => root.render(createElement(Probe, { selected: rowAt(5) })));
    assert.equal(current?.state, "loading");
    await serveRows(binding.authority.dayState.rows, panelAt(5), RUN);
    assert.equal(current?.state, "loaded"); assert.equal(current?.snapshot?.detail.rowRevision, 5);
    assert.equal(refreshed, 0); assert.deepEqual(reads, []);
  });
  it("keeps the loaded logs under one tag after a failed refresh, and hides them for an identity refusal", async () => {
    const h = commandBindingFixture();
    const { client, reads } = unreadable();
    const rows = h.binding.authority.dayState.rows;
    await serveRows(rows, servedRun, RUN);
    await mount(bound(client, h.binding, selection()));
    assert.deepEqual(shownLogs(), [[], true]);
    await serveRows(rows, client, RUN, refused("DASHBOARD_READ_FAILED", true));
    assert.deepEqual(shownLogs(), [["Couldn't refresh logs"], true]);
    await serveRows(rows, client, RUN, refused("LOGS_IDENTITY_REFUSED", false));
    assert.deepEqual(shownLogs(), [["These logs don't match this run."], false]);
    await serveRows(rows, servedRun, RUN);
    assert.deepEqual(shownLogs(), [[], true]);
    assert.deepEqual(reads, []);
  });
  it.each(["run", "attempt", "trace", "workflow", "operator"] as const)("keeps logs after a failed refresh for the same run only, and never for another %s", async other => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const rows = h.binding.authority.dayState.rows;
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
    await serveRows(rows, client, RUN, refused("DASHBOARD_READ_FAILED", true));
    assert.deepEqual([current?.state, current?.snapshot?.logs.rows?.length, current?.onDecision], ["failed", 1, undefined]);
    if (other === "run") await serveRows(rows, client, OTHER, refused("DASHBOARD_READ_FAILED", true));
    await act(async () => root.render(createElement(Probe, { selected: changed[other], binding: nextBinding })));
    assert.deepEqual([current?.state, current?.snapshot], ["failed", undefined]);
  });
  it.each([
    ["an identity refusal from the server", () => refused("LOGS_IDENTITY_REFUSED", false), "These logs don't match this run."],
    ["logs of another run", () => ({ state: "available" as const, detail: detail(), logs: page(OTHER), sections: [] }), "These logs don't match this run."],
    ["a run that is gone", () => refused("TARGET_NOT_FOUND", false), "Couldn't load logs."],
  ] as const)("forgets the kept logs after %s, until a read works again", async (_name, final, text) => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const rows = h.binding.authority.dayState.rows;
    await serveRows(rows, servedRun, RUN);
    await mount(bound(client, h.binding, selection()));
    assert.deepEqual(shownLogs(), [[], true]);
    await serveRows(rows, client, RUN, readFailure());
    assert.deepEqual(shownLogs(), [["Couldn't refresh logs"], true]);
    await serveRows(rows, client, RUN, final());
    assert.deepEqual(shownLogs(), [[text], false]);
    await serveRows(rows, client, RUN, readFailure());
    assert.deepEqual(shownLogs(), [["Couldn't load logs."], false]);
    await serveRows(rows, servedRun, RUN);
    assert.deepEqual(shownLogs(), [[], true]);
    await serveRows(rows, client, RUN, readFailure());
    assert.deepEqual(shownLogs(), [["Couldn't refresh logs"], true]);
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
    const answered = () => [alerts(), (document.body.textContent ?? "").includes(text), button("Replay exact decision").length];
    assert.deepEqual(answered(), [[], true, replays]);
    await serveRows(binding.authority.dayState.rows, client, RUN, readFailure());
    assert.deepEqual(answered(), [["Couldn't refresh logs"], true, replays]);
  });
  it("reports a linked step as gone only from loaded logs, never from old ones", async () => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const rows = h.binding.authority.dayState.rows;
    const linked = (initialStepId?: string) => createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { key: initialStepId, selection: selection(), initialStepId }) }) });
    await serveRows(rows, servedRun, RUN);
    const root = await mount(linked());
    await serveRows(rows, client, RUN, readFailure());
    await act(async () => root.render(linked("later-failure")));
    assert.deepEqual(shownLogs(), [["Couldn't refresh logs"], true]);
    await serveRows(rows, servedRun, RUN);
    assert.deepEqual(shownLogs(), [["This run or step no longer exists."], false]);
  });
});
