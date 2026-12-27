// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { PRODUCT_WORKFLOW_COMPOSITION } from "../../../src/dashboard/app/workflow-sources.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { LocalDateSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { notificationTargetRow } from "../../support/fixtures/dashboard/notification-target-row.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { serveNotificationList, serveReadyNotificationStatus } from "../../support/helpers/dashboard/serve-run-panel.js";

const target = { kind: "run" as const, runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day };
let root: Root | undefined;
const scrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

async function unmount() {
  await act(async () => root?.unmount());
  root = undefined;
}

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (scrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", scrollIntoView);
  else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

async function inbox(day: () => Promise<Response>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const { app } = createFixtureBff();
  const days: (AbortSignal | null | undefined)[] = [];
  const details: string[] = [];
  const writes: string[] = [];
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/dashboard") {
      days.push(init?.signal);
      return day();
    }
    if (path === `/api/v1/runs/${target.runId}`) details.push(path);
    if (path === "/api/v1/commands") writes.push(path);
    return app.request(url, init);
  } });
  const client = { ...transport, notificationTarget: async () => target,
    subscribeDay(input: Parameters<typeof transport.subscribeDay>[0]) {
      input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day) });
      serveNotificationList(input.rows, [notificationTargetRow(target, false, undefined)]);
      serveReadyNotificationStatus(input.rows);
      input.onState({ state: "live" });
      return { select() {}, close() {} };
    },
  };
  window.history.replaceState(null, "", "/?day=2026-08-02");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const children = createElement(DashboardApp, { workflowComposition: () => PRODUCT_WORKFLOW_COMPOSITION });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
  const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]');
  assert(bell);
  await act(async () => bell.click());
  const button = document.querySelector<HTMLButtonElement>("button.notice-main");
  assert(button);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => button.click());
  assert.equal(days.length, 1);
  const show = async (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  };
  return { days, details, writes, show };
}

const busy = async () => Response.json({ state: "error", code: "STORAGE_SNAPSHOT_CHANGED", message: "changed", retryable: true }, { status: 503 });
const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("resumes one historical retry after reveal and keeps the original three-attempt refusal", async () => {
  const { days, show, details, writes } = await inbox(busy);
  await show("hidden");
  await advance(750);
  assert.equal(days.length, 1);
  await show("visible");
  await show("visible");
  assert.equal(days.length, 2);
  await advance(249);
  assert.equal(days.length, 2);
  await advance(1);
  assert.equal(days.length, 3);
  assert(document.body.textContent?.includes("Could not open this run"));
  assert.equal(details.length, 0);
  assert.equal(writes.length, 0);
});

it("continues a historical click once when its day arrives hidden", async () => {
  const held = Promise.withResolvers<Response>();
  const { days, details, show, writes } = await inbox(() => held.promise);
  await show("hidden");
  await act(async () => held.resolve(Response.json(FIXTURE_DAY_WIRE)));
  assert.equal(details.length, 0);
  assert.equal(writes.length, 0);
  await show("visible");
  await show("visible");
  assert.equal(days.length, 1);
  assert.equal(details.length, 1);
  assert.equal(new URLSearchParams(location.search).get("run"), target.runId);
  assert.equal(writes.length, 1);
});

it.each(["backoff", "hidden", "fetch"])("retires historical navigation during %s on unmount", async phase => {
  const held = Promise.withResolvers<Response>();
  const { days, details, show, writes } = await inbox(phase === "fetch" ? () => held.promise : busy);
  if (phase === "hidden") {
    await show("hidden");
    await advance(250);
  }
  await unmount();
  assert.equal(days[0]?.aborted, true);
  await act(async () => held.resolve(Response.json(FIXTURE_DAY_WIRE)));
  await show("visible");
  await advance(750);
  assert.equal(days.length, 1);
  assert.equal(details.length, 0);
  assert.equal(writes.length, 0);
});

it("cancels the historical retry when Back supersedes the destination", async () => {
  const { days, details, writes } = await inbox(busy);
  await act(async () => {
    window.history.replaceState(window.history.state, "", "/?day=2026-08-01");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  assert.equal(days[0]?.aborted, true);
  await advance(750);
  assert.equal(days.length, 1);
  assert.equal(details.length, 0);
  assert.equal(writes.length, 0);
});

it("aborts an outstanding day fetch when a reopened notice replaces the earlier click", async () => {
  const held = Promise.withResolvers<Response>();
  const { days, details, writes } = await inbox(async () => (await held.promise).clone());
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]');
  assert(bell);
  await act(async () => bell.click());
  const next = document.querySelector<HTMLButtonElement>("button.notice-main");
  assert(next);
  await act(async () => next.click());
  assert.equal(days.length, 2);
  assert.equal(days[0]?.aborted, true);
  assert.equal(days[1]?.aborted, false);
  await act(async () => held.resolve(Response.json(FIXTURE_DAY_WIRE)));
  assert.equal(details.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(new URLSearchParams(location.search).get("run"), target.runId);
});
