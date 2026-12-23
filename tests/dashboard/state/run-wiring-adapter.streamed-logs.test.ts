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
import { OTHER, RUN, clientFor, detail, page, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, bound, commandBindingFixture, openStore, refused, serveRows, unreadable } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { mountRunWiring } from "../../support/helpers/dashboard/run-wiring-harness.js";

const mount = mountRunWiring();
const servedRun = clientFor(path => path.endsWith("/logs") ? { section: "logs", payload: page() } : detail());
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(alert => alert.textContent);
const shows = (text: string) => (document.body.textContent ?? "").includes(text);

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
  it("shows one short failure and no old logs after a failed refresh", async () => {
    const h = commandBindingFixture();
    const { client } = unreadable();
    const rows = h.binding.authority.dayState.rows;
    await serveRows(rows, servedRun, RUN);
    await mount(bound(client, h.binding, selection()));
    assert.deepEqual([alerts(), shows("Authoritative note 0")], [[], true]);
    await serveRows(rows, client, RUN, refused("DASHBOARD_READ_FAILED", true));
    assert.deepEqual([alerts(), shows("Authoritative note 0")], [["Couldn't load logs."], false]);
    await serveRows(rows, client, RUN, refused("TARGET_NOT_FOUND", false));
    assert.deepEqual([alerts(), shows("Authoritative note 0")], [["Couldn't load logs."], false]);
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
