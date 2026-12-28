// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { describe, it } from "vitest";
import { useRunWiring } from "../../../src/dashboard/state/run-wiring-adapter.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import { DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { LogSample } from "../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { AT, OTHER, RUN, clientFor, detail, page, restartedDetail, runningDetail, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, bound, commandBindingFixture, openStore, refused, serveRows, unreadable } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { spokenText } from "../../support/helpers/dashboard/spoken-text.js";

const mount = mountRunWiring();
const servedRun = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
const shows = (text: string) => spokenText(document.body).includes(text);

describe("served Logs wiring", () => {
  it("spins only current served work through a row change, refusals, recovery and waits", async () => {
    const { binding } = commandBindingFixture();
    const { rows } = binding.authority.dayState;
    const { client, reads } = unreadable();
    const running = (rowRevision: number, changes: Record<string, unknown> = {}): LogSelection => ({ ...selection(),
      row: QueueSurfaceWireSchema.parse({ ...selection().row, status: "running", rowRevision, endedAt: { state: "absent", reason: "running" }, ...changes }) });
    const panel = (selected: LogSelection, next: boolean) => clientFor(path => path.endsWith("/logs")
      ? { section: "logs", payload: page() } : runningDetail(selected, next));
    const check = (message: string, moving: boolean) => {
      const feed = document.querySelector('[aria-label="Run logs"]');
      const note = [...feed?.querySelectorAll("p") ?? []].find(line => line.textContent === message);
      assert.ok(note, message);
      if (message.endsWith("Running")) assert.equal(note.previousElementSibling?.classList.contains("animate-spin"), moving);
      assert.equal(feed?.querySelectorAll(".animate-spin").length, Number(moving), message);
    };
    const first = running(3), second = running(4);
    await serveRows(rows, panel(first, false), RUN);
    const root = await mount(bound(client, binding, first));
    const show = (selected: LogSelection) => act(async () => root.render(bound(client, binding, selected)));
    check("Read request · Running", true);
    await show(second);
    assert.ok(shows("Refreshing"));
    check("Read request · Running", false);
    const refuse = () => act(() => serveRows(rows, client, RUN, refused("DASHBOARD_READ_FAILED", true)));
    await refuse();
    check("Read request · Running", false);
    await refuse();
    assert.deepEqual(alerts(), ["Could not load logs"]);
    check("Read request · Running", false);
    await act(() => serveRows(rows, panel(second, true), RUN));
    assert.ok(shows("Read request · Done"));
    check("Check dates · Running", true);
    await refuse();
    check("Check dates · Running", false);
    await act(() => serveRows(rows, panel(second, true), RUN));
    check("Check dates · Running", true);
    await show(running(4, { pauseControl: { state: "paused", expectedVersion: 4, command: "resume" } }));
    check("Check dates · Running", false);
    await show(running(4, { status: "awaiting-approval" }));
    check("Check dates · Running", false);
    await show(running(4, { operatorWait: { state: "present", kind: "duo", system: "ucpath", since: AT } }));
    check("Approve the Duo push on your phone to sign in to UCPath.", false);
    await show(second);
    check("Check dates · Running", true);
    assert.deepEqual(reads, []);
  });
  it("keeps interrupted starts visible and spins only the latest execution of each running node through cancellation", async () => {
    const { binding } = commandBindingFixture();
    const { client, reads } = unreadable();
    const selected = (status: "running" | "cancelling", rowRevision: number): LogSelection => ({ ...selection(),
      row: QueueSurfaceWireSchema.parse({ ...selection().row, attempt: 2, status, rowRevision, endedAt: { state: "absent", reason: "running" } }) });
    const serve = (row: LogSelection, finished: boolean) => serveRows(binding.authority.dayState.rows, clientFor(path => path.endsWith("/logs")
      ? { section: "logs", payload: page() } : restartedDetail(row, finished)), RUN);
    const rings = () => [...document.querySelectorAll('[aria-label="Run logs"] svg.lucide-loader-circle')].map(icon =>
      [icon.nextElementSibling?.textContent, icon.classList.contains("animate-spin")]);
    const running = selected("running", 7);
    await serve(running, false);
    const root = await mount(bound(client, binding, running));
    const previous = ["Read file · Running", false];
    const interrupted = ["Read request · Running", false];
    const concurrent = ["Check dates · Running", true];
    assert.deepEqual(rings(), [previous, concurrent, interrupted, ["Read request · Running", true]]);
    const duo = { state: "present", kind: "duo", system: "ucpath", since: AT };
    const waiting = { ...running, row: QueueSurfaceWireSchema.parse({ ...running.row, operatorWait: duo }) };
    await act(async () => root.render(bound(client, binding, waiting)));
    assert.ok(shows("Approve the Duo push on your phone to sign in to UCPath."));
    assert.deepEqual(rings(), [previous, ["Check dates · Running", false], interrupted]);
    const cancelling = selected("cancelling", 8);
    await act(() => serve(cancelling, true));
    await act(async () => root.render(bound(client, binding, cancelling)));
    assert.ok(shows("Read request · Done"));
    assert.ok(document.querySelector('[aria-current="step"][aria-label^="Check dates · Cancelling"]'));
    assert.deepEqual(rings(), [previous, concurrent, interrupted]);
    assert.deepEqual(reads, []);
  });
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
    assert.doesNotMatch(text, /Could not load logs|No actions yet|Approve match|Reading the employment record/);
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
    assert.ok(text.includes("Could not load logs"));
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
  it("reports a linked step as gone only once the logs are loaded, not while they refresh", async () => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const served = selection();
    const newer: LogSelection = { ...served, row: { ...served.row, rowRevision: RowRevisionSchema.parse(served.row.rowRevision + 1) } };
    const linked = (selected: LogSelection) => createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: h.binding,
      children: createElement(LogSample, { selection: selected, initialStepId: "later-failure" }) }) });
    await serveRows(h.binding.authority.dayState.rows, servedRun, RUN);
    const root = await mount(linked(newer));
    assert.deepEqual([alerts(), shows("Refreshing"), shows("Authoritative note 0")], [[], true, true]);
    await act(async () => root.render(linked(served)));
    assert.deepEqual([alerts(), shows("Refreshing"), shows("Authoritative note 0")], [["This run or step no longer exists."], false, false]);
  });
});
