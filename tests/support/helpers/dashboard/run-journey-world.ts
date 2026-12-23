import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { projectRunLogs, readRunLogs } from "../../../../src/dashboard/state/run-log-adapter.js";
import { StartPlanWireSchema, type StartPlanRequest } from "../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { scaledMs } from "../../time-scale.js";
import { startDashboardJourneyProcess } from "../backend/dashboard-journey-process.js";
import { createDashboardAppMount } from "./dashboard-app-mount.js";
import { loadLazyPages } from "./lazy-pages.js";

const POLL_MS = 25;

async function seen<T>(read: () => T | undefined | null, what: string, diagnostics: () => Promise<string>): Promise<T> {
  const deadline = systemClock.monotonicMs() + scaledMs(30_000);
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    if (systemClock.monotonicMs() > deadline) throw new Error(`timed out waiting for ${what}\n${await diagnostics()}`);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, POLL_MS)); });
  }
}

async function rereadLogs(client: DashboardClient, runId: string): Promise<string> {
  try {
    const day = await client.dashboardDay(systemClock.todayLocal());
    const row = day.queueSurfaces.find(candidate => candidate.runId === runId);
    if (row === undefined) return "the run has no Queue row";
    const snapshot = await readRunLogs(client, { row, workflowLabel: "" }, AbortSignal.timeout(scaledMs(10_000)));
    projectRunLogs(snapshot, client);
    return `readable at revision ${snapshot.detail.rowRevision}`;
  } catch (error) {
    return String(error);
  }
}

type StartOptions = Partial<Pick<StartPlanRequest, "dryRun" | "selectedStepKeys" | "stepOmissions">>;

async function startRun(origin: string, workflowId: string, submission: Readonly<Record<string, unknown>>, options: StartOptions): Promise<string> {
  const opened = await fetch(`${origin}/api/v1/profile/state`);
  const session = opened.headers.get("x-relay-session");
  assert.ok(session, await opened.text());
  const post = async (route: string, body: unknown): Promise<unknown> => {
    const response = await fetch(`${origin}/api/v1/${route}`, { method: "POST",
      headers: { origin, "content-type": "application/json", "x-relay-session": session }, body: JSON.stringify(body) });
    const answer = await response.text();
    assert.ok(response.ok, `${route} refused: ${answer}`);
    return JSON.parse(answer);
  };
  const plan = StartPlanWireSchema.parse(await post("start-plans", { workflowId, submissions: [submission], dryRun: false, ...options }));
  assert.deepEqual(plan.refused, []);
  const started = CommandResultSchema.parse(await post("commands", { commandId: randomUUID(), family: "start", type: "start-run",
    requestedAt: systemClock.now().toISOString(), requestedBy: "local-operator", source: "run-start",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints }));
  assert.ok(started.state === "applied", JSON.stringify(started));
  const run = started.affectedTargets.find(target => target.family === "run");
  assert.ok(run?.family === "run", JSON.stringify(started));
  return run.runId;
}

export function buttonsIn(scope: ParentNode): HTMLButtonElement[] {
  return [...scope.querySelectorAll("button")];
}

function enabledButton(scope: ParentNode | null, name: RegExp) {
  return scope === null ? undefined : buttonsIn(scope).find(node => name.test(node.textContent ?? "") && !node.disabled);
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
    const input = await waitFor(() => [...scope()?.querySelectorAll("input") ?? []].find(node => node.labels?.[0]?.textContent === label), `the ${label} field`);
    await act(async () => { typeInto(input, text); });
  };
  return { press, choose, type };
}

export function createRunJourneyWorld() {
  const cleanups: (() => Promise<void> | void)[] = [];
  const screen = createDashboardAppMount();
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;

  async function open() {
    const dashboard = await startDashboardJourneyProcess(cleanups);
    const { origin } = dashboard;
    let shown: Readonly<{ client: DashboardClient; runId: string }> | undefined;
    const diagnostics = () => JSON.stringify({ screen: document.body.textContent, runs: dashboard.stored.runs(), failures: dashboard.stored.failures(), output: dashboard.output().slice(-6_000) });
    const waitFor: WaitFor = (read, what) => seen(read, what, async () =>
      `logs read again: ${shown === undefined ? "no run is open" : await rereadLogs(shown.client, shown.runId)}\n${diagnostics()}`);
    return { ...dashboard, waitFor, ...screenActions(waitFor),
      start: (workflowId: string, submission: Readonly<Record<string, unknown>>, options: StartOptions = {}) => startRun(origin, workflowId, submission, options),
      waitingOnAnswer: (runId: string, state: "parked-gate" | "parked-write" = "parked-gate") =>
        waitFor(() => dashboard.stored.runs().find(run => run.runId === runId && run.state === state), `run ${runId} to reach ${state}`),
      async ends(runId: string, outcome: string) {
        const run = await waitFor(() => dashboard.stored.runs().find(stored => stored.runId === runId && stored.state === "terminal"), `run ${runId} to end`);
        assert.equal(run.outcome, outcome, diagnostics());
      },
      async show(runId: string) {
        await screen.dispose();
        window.history.replaceState(null, "", `/?day=${systemClock.todayLocal()}&run=${runId}`);
        const client = createDashboardClient({ baseUrl: origin, fetchImpl: (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set("origin", origin);
          return fetch(url, { ...init, headers });
        } });
        shown = { client, runId };
        await screen.mountSurface(client, createElement(DashboardApp));
        await loadLazyPages();
      } };
  }

  async function cleanup() {
    await screen.dispose();
    window.sessionStorage.clear();
    for (const step of cleanups.splice(0).reverse()) await step();
  }
  return { open, cleanup };
}
