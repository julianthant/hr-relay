// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { PRODUCT_WORKFLOW_COMPOSITION } from "../../../src/dashboard/app/workflow-sources.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { readDeadlineExpired, SETTINGS_READ_DEADLINE_MS } from "../../../src/dashboard/client/read-deadline.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { LocalDateSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { notificationTargetRow } from "../../support/fixtures/dashboard/notification-target-row.js";
import { FIXTURE_FAILURE_SECTIONS } from "../../support/fixtures/dashboard/run-detail/receipts-failures.js";
import { notificationMounts } from "../../support/helpers/dashboard/notification-mounts.js";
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

function failureTarget() {
  const section = FIXTURE_FAILURE_SECTIONS[target.runId].failure;
  assert(section.section === "failure" && section.payload.state === "available");
  return { ...target, kind: "failure" as const, failureId: section.payload.value.failureId };
}

function watchListeners() {
  const added = vi.spyOn(window, "addEventListener");
  const removed = vi.spyOn(window, "removeEventListener");
  const waiting = vi.spyOn(document, "addEventListener");
  const released = vi.spyOn(document, "removeEventListener");
  return () => ({
    history: added.mock.calls.filter(([name]) => name === "popstate").length - removed.mock.calls.filter(([name]) => name === "popstate").length,
    visibility: waiting.mock.calls.filter(([name]) => name === "visibilitychange").length - released.mock.calls.filter(([name]) => name === "visibilitychange").length,
  });
}

function environment() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
}

type Hold = { phase: "detail" | "failure" | "local" | "before-section"; until: Promise<void> };

async function inbox(day: () => Promise<Response>, hold?: Hold, search = false) {
  environment();
  const destination = hold?.phase === "failure" || hold?.phase === "before-section" ? failureTarget() : target;
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const { app } = createFixtureBff();
  const days: (AbortSignal | null | undefined)[] = [];
  const details: string[] = [];
  const sections: string[] = [];
  const streams: string[] = [];
  let rows: Parameters<typeof serveNotificationList>[0];
  const writes: string[] = [];
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/dashboard") {
      days.push(init?.signal);
      return day();
    }
    if (path === `/api/v1/runs/${target.runId}`) {
      details.push(path);
      if (hold && hold.phase !== "failure") await hold.until;
    }
    if (path === `/api/v1/runs/${target.runId}/failure`) {
      sections.push(path);
      if (hold?.phase === "failure") await hold.until;
    }
    if (path === "/api/v1/commands") writes.push(path);
    return app.request(url, init);
  } });
  const client = { ...transport, notificationTarget: async () => destination,
    subscribeDay(input: Parameters<typeof transport.subscribeDay>[0]) {
      streams.push(input.day);
      rows = input.rows;
      input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day) });
      serveNotificationList(input.rows, hold?.phase === "local" ? [] : [notificationTargetRow(destination, false, undefined)]);
      serveReadyNotificationStatus(input.rows);
      input.onState({ state: "live" });
      return { select() {}, close() {} };
    },
  };
  window.history.replaceState(null, "", "/?day=2026-08-02");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const commandResults = [{
    id: "local-refusal", targetRunId: target.runId, partitionDay: target.day, expectedVersion: 1, subject: "Earlier request", workflowLabel: "Person Lookup",
    actionLabel: "Cancel run", clock: "9:41 AM", actorId: "local-operator",
    settlement: { kind: "refused", reason: "conflict", problem: "Changed", message: "Changed", currentVersion: 2 },
  }] as const;
  const useSearch = () => ({ today: target.day, counts: {}, results: [
    { id: target.runId, subject: "Earlier run", workflow: "Person Lookup", day: target.day, state: "Failed", status: "failed" as const, destination: target },
  ] });
  const harness = search ? { useSearch } : hold?.phase === "local" ? { commandResults } : undefined;
  const composition = harness ? { ...PRODUCT_WORKFLOW_COMPOSITION, harness } : PRODUCT_WORKFLOW_COMPOSITION;
  const children = createElement(DashboardApp, { workflowComposition: () => composition });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
  const trigger = document.querySelector<HTMLButtonElement>(search ? 'button[aria-label="Search"]' : 'button[aria-label^="Notifications,"]');
  assert(trigger);
  await act(async () => trigger.click());
  const button = document.querySelector<HTMLElement>(search ? `.search-palette-row[data-value="run:${target.runId}"]` : "button.notice-main");
  assert(button);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const listeners = watchListeners();
  const route = location.search;
  await act(async () => button.click());
  assert.equal(days.length, 1);
  const show = async (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  };
  const invalidate = () => act(async () => serveNotificationList(rows, []));
  return { days, details, writes, show, listeners, invalidate, sections, streams, route, button };
}

const busy = async () => Response.json({ state: "error", code: "STORAGE_SNAPSHOT_CHANGED", message: "changed", retryable: true }, { status: 503 });
const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it.each(["fetch", "body"])("refuses an expired historical day during %s and ignores a late answer", async phase => {
  const held = Promise.withResolvers<void>();
  const response = Response.json(FIXTURE_DAY_WIRE);
  const json: () => Promise<unknown> = response.json.bind(response);
  const body = vi.spyOn(response, "json").mockImplementation(async () => {
    await held.promise;
    return json();
  });
  const { days, details, writes, route, listeners } = await inbox(async () => {
    if (phase === "fetch") await held.promise;
    return response;
  });
  assert.equal(body.mock.calls.length, phase === "fetch" ? 0 : 1);
  await advance(SETTINGS_READ_DEADLINE_MS);
  assert.equal(days[0]?.aborted, true);
  assert.ok(readDeadlineExpired(days[0]?.reason));
  assert(document.body.textContent?.includes("Could not open this run"));
  assert.deepEqual(listeners(), { history: 0, visibility: 0 });
  await act(async () => held.resolve());
  assert.equal(days.length, 1);
  assert.equal(details.length, 0);
  assert.equal(writes.length, 0);
  assert.equal(location.search, route);
});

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

async function escapeRail() {
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
}

it.each(["fetch", "hidden", "query"])("releases historical Search navigation on same-day replacement during %s", async phase => {
  const held = Promise.withResolvers<Response>();
  const { days, details, show, writes, listeners, streams, route } = await inbox(() => held.promise, undefined, true);
  if (phase === "hidden") {
    await show("hidden");
    await act(async () => held.resolve(Response.json(FIXTURE_DAY_WIRE)));
    assert.equal(details.length, 0);
  }
  const active = listeners();
  if (phase === "query") {
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Search Relay"]');
    assert(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "Earlier");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(field.isConnected, true);
  } else {
    await escapeRail();
    assert(!document.querySelector(".search-palette"));
  }
  const replaced = location.search;
  assert.notEqual(replaced, route);
  assert.equal(new URLSearchParams(replaced).get("day"), "2026-08-02");
  assert.equal(days[0]?.aborted, true);
  assert.deepEqual(active, { history: 1, visibility: phase === "hidden" ? 1 : 0 });
  assert.deepEqual(listeners(), { history: 0, visibility: 0 });
  if (phase !== "hidden") await act(async () => held.resolve(Response.json(FIXTURE_DAY_WIRE)));
  await show("visible");
  await advance(750);
  assert.equal(days.length, 1);
  assert.equal(details.length, 0);
  assert.equal(writes.length, 0);
  assert.equal(streams.length, 1);
  assert.equal(location.search, replaced);
  assert(!document.querySelector(".search-palette-notice"));
});

it.each(["fetch", "backoff", "hidden", "removed"])("releases historical navigation immediately on rail disposal during %s", async phase => {
  const held = Promise.withResolvers<Response>();
  const { days, details, show, writes, listeners, invalidate, streams, route } = await inbox(phase === "fetch" || phase === "removed" ? () => held.promise : busy);
  if (phase === "hidden") {
    await show("hidden");
    await advance(250);
  }
  assert.deepEqual(listeners(), { history: 1, visibility: phase === "hidden" ? 1 : 0 });
  if (phase === "removed") await invalidate();
  else await escapeRail();
  assert.equal(days[0]?.aborted, true);
  assert.deepEqual(listeners(), { history: 0, visibility: 0 });
  await act(async () => held.resolve(Response.json(FIXTURE_DAY_WIRE)));
  await show("visible");
  await advance(750);
  assert.equal(days.length, 1);
  assert.equal(details.length, 0);
  assert.equal(writes.length, 0);
  assert.equal(streams.length, 1);
  assert.equal(location.search, route);
});

it.each(["detail", "failure", "local", "before-section"] as const)("settles a hidden historical %s once on reveal", async phase => {
  const held = Promise.withResolvers<void>();
  const { days, details, show, writes, sections, streams, route, button, listeners } = await inbox(async () => Response.json(FIXTURE_DAY_WIRE), { phase, until: held.promise });
  assert.equal(details.length, 1);
  assert.equal(sections.length, phase === "failure" ? 1 : 0);
  await show("hidden");
  await act(async () => held.resolve());
  assert.equal(location.search, route);
  assert.equal(streams.length, 1);
  assert.equal(button.isConnected, true);
  assert.equal(button.closest("li")?.dataset.unread, "true");
  assert.equal(writes.length, 0);
  assert.equal(sections.length, phase === "failure" ? 1 : 0);
  assert.deepEqual(listeners(), { history: 1, visibility: 1 });
  await show("visible");
  await show("visible");
  assert.equal(days.length, 1);
  assert.equal(details.length, 1);
  assert.equal(sections.length, phase === "failure" || phase === "before-section" ? 1 : 0);
  assert.equal(new URLSearchParams(location.search).get("run"), target.runId);
  assert.deepEqual(streams, ["2026-08-02", target.day]);
  assert.equal(writes.length, phase === "local" ? 0 : 1);
  assert.equal(button.isConnected, false);
  if (phase === "local") {
    const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]');
    assert(bell);
    await act(async () => bell.click());
    assert(!document.querySelector("button.notice-main"));
  }
});

it.each(["detail", "failure"] as const)("discards a hidden historical %s when Escape precedes reveal", async phase => {
  const held = Promise.withResolvers<void>();
  const { days, show, writes, streams, route, listeners } = await inbox(async () => Response.json(FIXTURE_DAY_WIRE), { phase, until: held.promise });
  await show("hidden");
  await act(async () => held.resolve());
  await escapeRail();
  assert.equal(days[0]?.aborted, true);
  assert.deepEqual(listeners(), { history: 0, visibility: 0 });
  await show("visible");
  assert.equal(location.search, route);
  assert.equal(streams.length, 1);
  assert.equal(writes.length, 0);
});

it("aborts the held second failure section when Settings keeps the draft", async () => {
  environment();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  const { requested, mountInbox } = notificationMounts(() => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    return { host, root };
  });
  requested.target = failureTarget();
  const held = Promise.withResolvers<void>();
  const sections: (AbortSignal | null | undefined)[] = [];
  let writes = 0;
  const { targetButton, draft } = await mountInbox(false, false, "settings", async (path, respond, init) => {
    if (path === "/api/v1/commands") writes++;
    if (path === `/api/v1/runs/${target.runId}/failure`) {
      sections.push(init?.signal);
      if (sections.length === 2) await held.promise;
    }
    return respond();
  });
  assert(draft);
  const route = location.search;
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(item => item.textContent === label);
    assert(button);
    await act(async () => button.click());
  };
  await act(async () => targetButton.click());
  const listeners = watchListeners();
  await click("Discard changes");
  assert.equal(sections.length, 2);
  assert.equal(listeners().history, 1);
  await click("Keep editing");
  assert.equal(sections[1]?.aborted, true);
  assert.equal(listeners().history, 0);
  await act(async () => held.resolve());
  assert.equal(draft.input.value, draft.value);
  assert.equal(location.search, route);
  assert.equal(targetButton.closest("li")?.dataset.unread, "true");
  assert.equal(writes, 0);
});
