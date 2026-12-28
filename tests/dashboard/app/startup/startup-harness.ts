import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
if (typeof Element.prototype.scrollIntoView !== "function") Element.prototype.scrollIntoView = () => {};

export function dashboardServer(onSnapshot?: (reset: () => void) => void, deferred?: (publish: (count?: number) => void) => void, selectedDay = FIXTURE_DAY_WIRE.day) {
  const { app } = createFixtureBff();
  return (url: string, init?: RequestInit): Response | Promise<Response> => {
    if (!url.includes("/events/v1?")) return app.request(url, init);
    const day = { ...FIXTURE_DAY_WIRE, day: selectedDay };
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      const send = (message: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`));
      send({ type: "hello", wireVersion: 1, descriptorHash: day.descriptorHash, projectionGeneration: day.projectionGeneration, cursor: day.snapshotCursor });
      send({ type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor: day.snapshotCursor,
        ...(deferred ? { monthCountsPending: true, payload: { ...day, monthCounts: [] } } : { payload: day }) });
      let cursor = 1;
      deferred?.(count => {
        const monthCountResult = count === undefined ? { state: "unavailable", code: "DASHBOARD_READ_FAILED" } : { state: "available", value: [{ day: day.day, count }] };
        send({ type: "change", topic: "dashboard-day", rows: [], position: 0, after: `pc:${cursor}`, cursor: `pc:${++cursor}`, monthCountResult });
      });
      onSnapshot?.(() => send({ type: "reset-required", reason: "cursor-expired", cursor: day.snapshotCursor }));
      init?.signal?.addEventListener("abort", () => { try { controller.close(); } catch { return; } }, { once: true });
    } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
}

export type Answer = () => Response | Promise<Response>;
export async function start(answers: Record<string, Answer>, fallback?: (url: string, init?: RequestInit) => Response | Promise<Response>,
  launch: string | { at: string; prestartDay: () => string | undefined } = "/", workflowComposition = MOCK_WORKFLOW_COMPOSITION) {
  const at = typeof launch === "string" ? launch : launch.at;
  const previous = window.location.href; window.history.replaceState(null, "", at);
  const paths: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://localhost:3938",
    ...(typeof launch === "string" ? {} : { prestartDay: launch.prestartDay }),
    fetchImpl: async (url, init) => {
    const path = new URL(url).pathname; paths.push(path);
    const answer = answers[path]; if (answer === undefined && fallback !== undefined) return fallback(url, init); assert.ok(answer, `unexpected request ${path}`); return answer();
  } });
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  let signInFrames = 0;
  const frames: string[] = [];
  let firstDashboard = "";
  const watcher = new MutationObserver(() => {
    const onboarding = host.querySelector(".hub-onboarding") !== null;
    if (onboarding) signInFrames++;
    const frame = host.querySelector("[data-startup-loading]") ? "loading" : onboarding ? "sign-in"
      : [...host.querySelectorAll('[data-slot="skeleton"], [data-loading-layout], [aria-busy="true"]:not(button)')].some(part => part.closest("[hidden]") === null) ? "skeleton" : host.querySelector(".dashboard-shell") ? "dashboard" : "other";
    if (frames.at(-1) !== frame) frames.push(frame);
    if (frame === "dashboard" && firstDashboard === "") firstDashboard = host.textContent ?? "";
  });
  watcher.observe(host, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden"] });
  await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition }) })));
  return { host, paths, frames, signInFrames: () => signInFrames, firstDashboard: () => firstDashboard,
    stop: async () => { watcher.disconnect(); await act(async () => root.unmount()); host.remove(); window.history.replaceState(null, "", previous); } };
}
export const never = (): Promise<Response> => new Promise(() => {});
export const active = { state: "active", profileId: "00000000-0000-4000-8000-000000000002", epoch: 1, duoState: "ready",
  account: { name: "A B", initials: "AB", timekeeper: "A B", timekeeperInitials: "AB" } };

export const READ_DELAY_MS = 2_500;
export const delayed = (server: (url: string, init?: RequestInit) => Response | Promise<Response>) =>
  async (url: string, init?: RequestInit) => { await new Promise(resolve => setTimeout(resolve, READ_DELAY_MS)); return server(url, init); };
