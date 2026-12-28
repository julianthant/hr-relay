import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { afterAll, beforeAll, vi } from "vitest";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { projectRunLogs, readRunLogs } from "../../../../src/dashboard/state/run-log-adapter.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { scaledMs } from "../../time-scale.js";
import { startDashboardJourneyProcess, takeJourneyTurn, type storedRows } from "../backend/dashboard-journey-process.js";
import { createJourneyCounter } from "../backend/journey-counts.js";
import { createDashboardAppMount } from "./dashboard-app-mount.js";
import { journeyRequests } from "./journey-requests.js";
import { loadLazyPages } from "./lazy-pages.js";

const POLL_MS = 25;
const TURN_WAIT_MS = 20 * 60_000;

export type JourneyCleanups = (() => Promise<void> | void)[];
type JourneyHost = Readonly<{ origin: string; output: () => string; stored: Pick<ReturnType<typeof storedRows>, "runs" | "failures" | "parkedWrites"> }>;
type JourneyApp = () => ReactElement;

async function seen<T>(read: () => T | undefined | null, what: string, diagnostics: () => Promise<string>): Promise<T> {
  const deadline = systemClock.monotonicMs() + scaledMs(30_000);
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    if (systemClock.monotonicMs() > deadline) throw new Error(`timed out waiting for ${what}\n${await diagnostics()}`);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, POLL_MS)); });
  }
}

async function servedRow(client: DashboardClient, runId: string) {
  const day = await client.dashboardDay(systemClock.todayLocal());
  return day.queueSurfaces.find(candidate => candidate.runId === runId);
}

async function openQueueRow(client: DashboardClient | undefined, runId: string) {
  assert.ok(client);
  const row = await servedRow(client, runId);
  assert.ok(row);
  return row;
}

async function rereadLogs(client: DashboardClient, runId: string): Promise<string> {
  try {
    const row = await servedRow(client, runId);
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

type TextField = HTMLInputElement | HTMLTextAreaElement;

function typeInto(input: TextField, text: string) {
  const { prototype } = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(input, text);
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
    const named = (node: TextField) => (node.getAttribute("aria-label") ?? node.labels?.[0]?.textContent) === label;
    const input = await waitFor(() => [...scope()?.querySelectorAll<TextField>("input, textarea") ?? []].find(named), `the ${label} field`);
    await act(async () => { typeInto(input, text); });
  };
  const pick = async (scope: () => ParentNode | null, row: string) => {
    const radio = await waitFor(() => [...scope()?.querySelectorAll<HTMLButtonElement>('[role="radio"]:enabled') ?? []].find(node => node.getAttribute("aria-label") === row), `the ${row} row`);
    await act(async () => { radio.click(); });
  };
  return { press, choose, type, pick };
}

function runFilesInTurn(count: ReturnType<typeof createJourneyCounter>) {
  let endTurn = () => {};
  beforeAll(async () => { endTurn = await takeJourneyTurn(count); }, TURN_WAIT_MS);
  afterAll(() => { endTurn(); });
}

function clientForWindow(origin: string) {
  return createDashboardClient({ baseUrl: origin, fetchImpl: (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    return fetch(url, { ...init, headers });
  } });
}

async function cleanupJourney(
  count: ReturnType<typeof createJourneyCounter>,
  screen: ReturnType<typeof createDashboardAppMount>,
  cleanups: JourneyCleanups,
) {
  count("cleanup-started");
  await screen.dispose();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  for (const step of cleanups.splice(0).reverse()) await step();
  count("cleanup-finished");
}

type SessionInput<Host> = Readonly<{ host: Host; screen: ReturnType<typeof createDashboardAppMount>; cleanups: JourneyCleanups; app: JourneyApp }>;

function journeySession<Host extends JourneyHost>({ host, screen, cleanups, app }: SessionInput<Host>) {
  const { origin, stored } = host;
  let shown: Readonly<{ client: DashboardClient; runId: string }> | undefined;
  const diagnostics = () => JSON.stringify({ screen: document.body.textContent, runs: stored.runs(), failures: stored.failures(), parkedWrites: stored.parkedWrites(),
    output: host.output().slice(-6_000) });
  const waitFor: WaitFor = (read, what) => seen(read, what, async () =>
    `logs read again: ${shown === undefined ? "no run is open" : await rereadLogs(shown.client, shown.runId)}\n${diagnostics()}`);
  return { ...host, client: clientForWindow(origin), waitFor, ...screenActions(waitFor), ...journeyRequests(origin),
    async secondWindow() {
      const other = createDashboardAppMount();
      cleanups.push(other.dispose);
      const client = clientForWindow(origin);
      await other.mountSurface(client, app());
      return client;
    },
    waitingOnAnswer: (runId: string, state: "parked-gate" | "parked-write" = "parked-gate") =>
      waitFor(() => stored.runs().find(run => run.runId === runId && run.state === state), `run ${runId} to reach ${state}`),
    async ends(runId: string, outcome: string) {
      const run = await waitFor(() => stored.runs().find(candidate => candidate.runId === runId && candidate.state === "terminal"), `run ${runId} to end`);
      assert.equal(run.outcome, outcome, diagnostics());
    },
    queueRow: (runId: string) => openQueueRow(shown?.client, runId),
    async show(runId?: string, section?: "review") {
      await screen.dispose();
      window.history.replaceState(null, "", `/?day=${systemClock.todayLocal()}${runId === undefined ? "" : `&run=${runId}`}${section === undefined ? "" : "&section=review"}`);
      const client = clientForWindow(origin);
      shown = runId === undefined ? undefined : { client, runId };
      await screen.mountSurface(client, app());
      await loadLazyPages();
    } };
}

export function createRunJourneyWorld() {
  const cleanups: JourneyCleanups = [];
  const screen = createDashboardAppMount();
  const count = createJourneyCounter(process.env, line => process.stdout.write(line));
  runFilesInTurn(count);
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;

  async function openHost<Host extends JourneyHost>(startHost: (cleanups: JourneyCleanups) => Promise<Host>, app: JourneyApp) {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
    });
    count("session-started");
    const host = await startHost(cleanups);
    count("session-ready");
    return journeySession({ host, screen, cleanups, app });
  }

  const open = (fault?: "fail-run-insert" | "assistant-models", capturedAt?: string) =>
    openHost(owned => startDashboardJourneyProcess(owned, fault, capturedAt), () => createElement(DashboardApp));

  return { open, openHost, cleanup: () => cleanupJourney(count, screen, cleanups) };
}
