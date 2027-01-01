// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { FrontendBootstrapWireSchema } from "../../../src/models/dashboard/bootstrap.js";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { serverLocalDay } from "../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
const activityPath = "/api/v1/reports/activity/population";

afterEach(async () => {
  await screen.dispose();
  vi.restoreAllMocks();
  await world.cleanup();
}, 60_000);

function visibility() {
  const shown = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  return (state: DocumentVisibilityState) => act(async () => {
    shown.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function observedClient(origin: string, read: (url: URL, forward: () => Promise<Response>) => Promise<Response>) {
  return createDashboardClient({ baseUrl: origin, fetchImpl: (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    return read(new URL(url), () => fetch(url, { ...init, headers }));
  } });
}

function openAnalytics(search: string) {
  return act(async () => {
    const current = window.history.state;
    assert.ok(current && typeof current === "object");
    const cursor = Reflect.get(current, "hrDashboardRouteCursor");
    assert.equal(typeof cursor, "number");
    const next = { ...current, hrDashboardRouteCursor: Number(cursor) + 1 };
    window.history.pushState(next, "", `/${search}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: next }));
  });
}

const queueOptions = () => document.querySelector<HTMLButtonElement>('header[aria-label="Queue header"] button[aria-label^="Options"]');
const dateMenu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Pick a date"]');

async function openQueueCalendar(trigger: HTMLButtonElement) {
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
  });
  const menu = document.querySelector('[role="menu"][aria-label="Queue options"]');
  assert.ok(menu);
  const date = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("Date"));
  assert.ok(date);
  await act(async () => {
    date.focus();
    date.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
  });
  const calendar = dateMenu();
  assert.ok(calendar);
  return calendar;
}

function retry() {
  const notice = [...document.querySelectorAll('[role="alert"]')].find(node => node.textContent?.includes("Could not check the date"));
  return notice?.querySelector<HTMLButtonElement>("button");
}

it("holds implicit Today through a failed wake and accepts one visible Retry", async () => {
  const relay = await world.open(undefined, "2026-12-22T08:30:00.000Z");
  const { serverClock } = await relay.client.bootstrap();
  const oldInstant = new Date(Date.parse(serverClock.now) - 86_400_000).toISOString();
  const oldDay = serverLocalDay({ ...serverClock, now: oldInstant }), today = serverLocalDay(serverClock);
  assert.notEqual(oldDay, today);
  const show = visibility();
  const failWake = Promise.withResolvers<void>();
  const readDays: string[] = [], reportEnds: (string | null)[] = [];
  let recoveredReads = 0;
  let sleeping = false;
  const observed = observedClient(relay.origin, async ({ pathname, searchParams }, forward) => {
    if (pathname === "/events/v1") readDays.push(searchParams.get("topics")?.split(",")[0] ?? "");
    if (pathname === activityPath) reportEnds.push(searchParams.get("to"));
    if (pathname !== "/api/v1/bootstrap") return forward();
    if (!sleeping) {
      const response = await forward();
      assert.ok(response.ok);
      const original = FrontendBootstrapWireSchema.parse(await response.json());
      return Response.json({ ...original, serverClock: { ...serverClock, now: oldInstant } });
    }
    recoveredReads += 1;
    if (recoveredReads < 3) {
      await failWake.promise;
      return Response.json({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Synthetic clock refusal", retryable: true }, { status: 503 });
    }
    return forward();
  });
  await screen.mountSurface(observed, createElement(DashboardApp));
  const columns = await relay.waitFor(() => document.querySelector<HTMLElement>(".dashboard-panel-columns"), "Queue and Logs");
  await relay.waitFor(() => readDays.includes(`dashboard-day:${oldDay}`) || undefined, "the original Queue stream");
  const calendar = await openQueueCalendar(await relay.waitFor(queueOptions, "Queue Options"));
  assert.equal(columns.contains(calendar), false);
  await show("hidden");
  sleeping = true;
  const wall = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => wall() + 86_400_000);
  assert.equal(recoveredReads, 0);

  await show("visible");
  assert.equal(columns.getAttribute("aria-hidden"), "true");
  assert.equal(columns.hasAttribute("inert"), true);
  assert.equal(calendar.isConnected, false);
  assert.equal(dateMenu(), null);
  assert.equal(document.querySelector('[role="menu"][aria-label="Queue options"]'), null);
  assert.equal(queueOptions(), null);
  assert.equal(new URLSearchParams(window.location.search).has("day"), false);
  for (const key of ["j", "k", "n", "r"]) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => { window.dispatchEvent(event); });
    assert.equal(event.defaultPrevented, false);
  }
  failWake.resolve();
  const button = await relay.waitFor(retry, "Retry for the refused date");
  assert.equal(columns.getAttribute("aria-hidden"), "true");
  assert.equal(queueOptions(), null);
  assert.equal(dateMenu(), null);
  assert.equal(recoveredReads, 1);
  assert.equal(readDays.includes(`dashboard-day:${today}`), false);
  await show("hidden");
  await act(async () => button.click());
  assert.equal(recoveredReads, 1);
  assert.equal(retry(), button);

  await show("visible");
  const repeated = await relay.waitFor(retry, "Retry after another refused wake");
  assert.equal(recoveredReads, 2);
  await act(async () => repeated.click());
  await relay.waitFor(() => columns.getAttribute("aria-hidden") === null && readDays.includes(`dashboard-day:${today}`) || undefined, "Queue on the confirmed day");
  assert.equal(recoveredReads, 3);
  assert.equal(document.querySelector(".dashboard-panel-columns"), columns);
  assert.ok(queueOptions());
  assert.equal(dateMenu(), null);
  assert.equal(new URLSearchParams(window.location.search).has("day"), false);
  assert.equal(retry(), undefined);
  assert.equal(readDays.filter(day => day === `dashboard-day:${today}`).length, 1);
  assert.deepEqual(reportEnds, []);
  await openAnalytics("?settings=activity");
  await loadLazyPages();
  await relay.waitFor(() => document.body.textContent?.includes("No runs in this period") || undefined, "Analytics on the confirmed day");
  assert.deepEqual(reportEnds, [today]);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

it("coalesces terminal day updates into one visible Analytics population and browse refresh", async () => {
  const relay = await world.open();
  const { serverClock } = await relay.client.bootstrap();
  const day = serverLocalDay(serverClock);
  const show = visibility();
  const population: { from: string | null; to: string | null; shown: DocumentVisibilityState }[] = [];
  const browse: DocumentVisibilityState[] = [];
  const runStates = new Map<string, string>();
  let frameReceived = false;
  const observed = observedClient(relay.origin, ({ pathname, searchParams }, forward) => {
    if (pathname === activityPath) population.push({ from: searchParams.get("from"), to: searchParams.get("to"), shown: document.visibilityState });
    if (pathname === `${activityPath}/selected`) browse.push(document.visibilityState);
    return forward();
  });
  const client: DashboardClient = { ...observed, subscribeDay: input => observed.subscribeDay({ ...input, onDay(frame, cursor, counts) {
    input.onDay(frame, cursor, counts);
    frameReceived = true;
    for (const row of frame.queueSurfaces) runStates.set(row.runId, row.status);
  } }) };
  const selection = encodeURIComponent(JSON.stringify({ activityBrowse: { metric: "completed", page: 0 } }));
  await screen.mountSurface(client, createElement(DashboardApp));
  await relay.waitFor(() => frameReceived || undefined, "the settled opening day");
  await openAnalytics(`?settings=activity&activity=${day}..${day}&view=${selection}`);
  await loadLazyPages();
  const results = await relay.waitFor(() => document.querySelector<HTMLElement>('[aria-label="Analytics results"]'), "Analytics results");
  await relay.waitFor(() => browse.length === 1 && results.getAttribute("aria-busy") === null || undefined, "the initial Analytics browse");
  assert.equal(population.length, 1);

  await show("hidden");
  const submissions = [10_800_001, 10_800_002].map(emplId => ({
    mode: "search", crmCheck: false, keepNonHdh: false, includeCrmDates: false, emplId: String(emplId),
  }));
  const runs = await relay.startBatch("person-lookup", submissions);
  for (const run of runs) await relay.ends(run, "done");
  await relay.waitFor(() => runs.every(run => runStates.get(run) === "done") || undefined, "both terminal rows over the real day stream");
  assert.deepEqual(population, [{ from: day, to: day, shown: "visible" }]);
  assert.deepEqual(browse, ["visible"]);

  await show("visible");
  await relay.waitFor(() => browse.length === 2 && results.getAttribute("aria-busy") === null || undefined, "refreshed Analytics browse");
  assert.deepEqual(population, [{ from: day, to: day, shown: "visible" }, { from: day, to: day, shown: "visible" }]);
  assert.deepEqual(browse, ["visible", "visible"]);
  assert.equal(results.querySelector('[role="alert"]'), null);
  assert.deepEqual(relay.stored.runs().map(run => run.runId), runs);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);
