import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterAll, beforeAll, vi } from "vitest";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { projectRunLogs, readRunLogs } from "../../../../src/dashboard/state/run-log-adapter.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { scaledMs } from "../../time-scale.js";
import { startDashboardJourneyProcess, takeJourneyTurn, type PrepareJourney } from "../backend/dashboard-journey-process.js";
import { createDashboardAppMount } from "./dashboard-app-mount.js";
import { journeyRequests } from "./journey-requests.js";
import { loadLazyPages } from "./lazy-pages.js";

const POLL_MS = 25;
const TURN_WAIT_MS = 20 * 60_000;

async function seen<T>(read: () => T | undefined | null, what: string, diagnostics: () => Promise<string>): Promise<T> {
  const deadline = systemClock.monotonicMs() + scaledMs(30_000);
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    if (systemClock.monotonicMs() > deadline) throw new Error(`timed out waiting for ${what}\n${await diagnostics()}`);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, POLL_MS)); });
  }
}

async function servedRow(client: DashboardClient, runId: string, partitionDay: string) {
  const day = await client.dashboardDay(partitionDay);
  return day.queueSurfaces.find(candidate => candidate.runId === runId);
}

async function openQueueRow(client: DashboardClient | undefined, runId: string, partitionDay: string) {
  assert.ok(client);
  const row = await servedRow(client, runId, partitionDay);
  assert.ok(row);
  return row;
}

async function rereadLogs(client: DashboardClient, runId: string, partitionDay: string): Promise<string> {
  try {
    const row = await servedRow(client, runId, partitionDay);
    if (row === undefined) return "the run has no Queue row";
    const snapshot = await readRunLogs(client, { row, workflowLabel: "" }, AbortSignal.timeout(scaledMs(10_000)));
    projectRunLogs(snapshot, client);
    return `readable at revision ${snapshot.detail.rowRevision}`;
  } catch (error) {
    return String(error);
  }
}

export function buttonsIn(scope: ParentNode): HTMLButtonElement[] {
  return [...scope.querySelectorAll("button")];
}

function enabledButton(scope: ParentNode | null, name: RegExp) {
  return scope === null ? undefined : buttonsIn(scope).find(node => [node.textContent, node.getAttribute("aria-label")].some(label => name.test(label ?? "")) && !node.disabled);
}

function typeInto(input: HTMLInputElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

type WaitFor = <T>(read: () => T | undefined | null, what: string) => Promise<T>;

function screenActions(waitFor: WaitFor) {
  const press = async (scope: () => ParentNode | null, name: RegExp) => {
    const button = await waitFor(() => enabledButton(scope(), name), `an enabled ${String(name)} button`);
    await act(async () => { button.click(); });
  };
  const choose = async (scope: () => ParentNode | null, picker: RegExp, option: string) => {
    await press(scope, picker);
    const offered = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    const item = await waitFor(() => offered().find(node => node.getAttribute("aria-label") === option), `the ${option} choice`);
    const labels = offered().map(node => node.getAttribute("aria-label"));
    await act(async () => { item.click(); });
    return labels;
  };
  const type = async (scope: () => ParentNode | null, label: string, text: string) => {
    const input = await waitFor(() => [...scope()?.querySelectorAll("input") ?? []].find(node => (node.getAttribute("aria-label") ?? node.labels?.[0]?.textContent) === label), `the ${label} field`);
    await act(async () => { typeInto(input, text); });
  };
  const pick = async (scope: () => ParentNode | null, row: string) => {
    const radio = await waitFor(() => [...scope()?.querySelectorAll<HTMLButtonElement>('[role="radio"]:enabled') ?? []].find(node => node.getAttribute("aria-label") === row), `the ${row} row`);
    await act(async () => { radio.click(); });
  };
  return { press, choose, type, pick };
}

function runFilesInTurn() {
  let endTurn = () => {};
  beforeAll(async () => { endTurn = await takeJourneyTurn(); }, TURN_WAIT_MS);
  afterAll(() => { endTurn(); });
}

function clientForWindow(origin: string) {
  return createDashboardClient({ baseUrl: origin, fetchImpl: (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    return fetch(url, { ...init, headers });
  } });
}

type JourneyFault = "fail-run-insert" | "refuse-retry" | "assistant-models";
type JourneyOpen = Readonly<{
  fault: JourneyFault | undefined;
  capturedAt: string | undefined;
  prepare: PrepareJourney | undefined;
  workflow: "synthetic-onboarding" | undefined;
}>;

async function openJourney(screen: ReturnType<typeof createDashboardAppMount>, cleanups: (() => Promise<void> | void)[],
  { fault, capturedAt, prepare, workflow }: JourneyOpen) {
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    disconnect() {}
  });
  const dashboard = await startDashboardJourneyProcess(cleanups, fault, capturedAt, { workflow, prepare });
  let { origin } = dashboard;
  let shown: Readonly<{ client: DashboardClient; runId: string; day: string }> | undefined;
  const diagnostics = () => JSON.stringify({ screen: document.body.textContent, runs: dashboard.stored.runs(), failures: dashboard.stored.failures(), parkedWrites: dashboard.stored.parkedWrites(),
    output: dashboard.output().slice(-6_000) });
  const waitFor: WaitFor = (read, what) => seen(read, what, async () =>
    `logs read again: ${shown === undefined ? "no run is open" : await rereadLogs(shown.client, shown.runId, shown.day)}\n${diagnostics()}`);
  const relay = { ...dashboard, client: clientForWindow(origin), waitFor, ...screenActions(waitFor), ...journeyRequests(origin),
    async secondWindow() {
      const other = createDashboardAppMount();
      cleanups.push(other.dispose);
      const client = clientForWindow(origin);
      await other.mountSurface(client, createElement(DashboardApp));
      return client;
    },
    async crashAndRestart() {
      await screen.dispose();
      origin = await dashboard.crashAndRestart();
      Object.assign(relay, { origin, client: clientForWindow(origin) }, journeyRequests(origin));
    },
    waitingOnAnswer: (runId: string, state: "parked-gate" | "parked-write" = "parked-gate") =>
      waitFor(() => dashboard.stored.runs().find(run => run.runId === runId && run.state === state), `run ${runId} to reach ${state}`),
    async ends(runId: string, outcome: string) {
      const run = await waitFor(() => dashboard.stored.runs().find(stored => stored.runId === runId && stored.state === "terminal"), `run ${runId} to end`);
      assert.equal(run.outcome, outcome, diagnostics());
    },
    queueRow: (runId: string) => openQueueRow(shown?.client, runId, dashboard.stored.runDay(runId)),
    async show(runId?: string, section?: "review") {
      await screen.dispose();
      const day = runId === undefined ? systemClock.todayLocal() : dashboard.stored.runDay(runId);
      window.history.replaceState(null, "", `/?day=${day}${runId === undefined ? "" : `&run=${runId}`}${section === undefined ? "" : "&section=review"}`);
      const client = clientForWindow(origin);
      shown = runId === undefined ? undefined : { client, runId, day };
      await screen.mountSurface(client, createElement(DashboardApp));
      await loadLazyPages();
    } };
  return relay;
}

export function createRunJourneyWorld(workflow?: "synthetic-onboarding") {
  const cleanups: (() => Promise<void> | void)[] = [];
  const screen = createDashboardAppMount();
  runFilesInTurn();
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;

  async function cleanup() {
    await screen.dispose();
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
    for (const step of cleanups.splice(0).reverse()) await step();
  }
  return { open: (fault?: JourneyFault, capturedAt?: string, prepare?: PrepareJourney) =>
    openJourney(screen, cleanups, { fault, capturedAt, prepare, workflow }), cleanup };
}
