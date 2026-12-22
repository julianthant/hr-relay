import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { scaledMs } from "../../time-scale.js";
import { startDashboardJourneyProcess } from "../backend/dashboard-journey-process.js";
import { createDashboardAppMount } from "./dashboard-app-mount.js";
import { loadLazyPages } from "./lazy-pages.js";

const POLL_MS = 25;

async function seen<T>(read: () => T | undefined | null, what: string, diagnostics: () => string): Promise<T> {
  const deadline = systemClock.monotonicMs() + scaledMs(60_000);
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    if (systemClock.monotonicMs() > deadline) throw new Error(`timed out waiting for ${what}\n${diagnostics()}`);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, POLL_MS)); });
  }
}

async function startRun(origin: string, workflowId: string, submission: Readonly<Record<string, unknown>>): Promise<string> {
  const opened = await fetch(`${origin}/api/v1/profile/state`);
  const session = opened.headers.get("x-relay-session");
  assert.ok(session, await opened.text());
  const post = async (route: string, body: unknown): Promise<unknown> => (await fetch(`${origin}/api/v1/${route}`, { method: "POST",
    headers: { origin, "content-type": "application/json", "x-relay-session": session }, body: JSON.stringify(body) })).json();
  const plan = StartPlanWireSchema.parse(await post("start-plans", { workflowId, submissions: [submission], dryRun: false }));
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

export function createRunJourneyWorld() {
  const cleanups: (() => Promise<void> | void)[] = [];
  const screen = createDashboardAppMount();
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;

  async function open() {
    const dashboard = await startDashboardJourneyProcess(cleanups);
    const { origin } = dashboard;
    const diagnostics = () => JSON.stringify({ screen: document.body.textContent, runs: dashboard.stored.runs(), output: dashboard.output().slice(-6_000) });
    const waitFor = <T>(read: () => T | undefined | null, what: string) => seen(read, what, diagnostics);
    const press = async (scope: () => ParentNode | null, name: RegExp) => {
      const button = await waitFor(() => enabledButton(scope(), name), `an enabled ${String(name)} button`);
      await act(async () => { button.click(); });
    };
    return { ...dashboard, waitFor, press,
      start: (workflowId: string, submission: Readonly<Record<string, unknown>>) => startRun(origin, workflowId, submission),
      settled: (runId: string) => waitFor(() => dashboard.stored.runs().find(run => run.runId === runId && run.state === "terminal"), `run ${runId} to settle`),
      async show(runId: string) {
        window.history.replaceState(null, "", `/?day=${systemClock.todayLocal()}&run=${runId}`);
        const client = createDashboardClient({ baseUrl: origin, fetchImpl: (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set("origin", origin);
          return fetch(url, { ...init, headers });
        } });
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
