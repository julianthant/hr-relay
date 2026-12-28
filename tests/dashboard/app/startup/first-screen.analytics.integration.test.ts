// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { DAY } from "../../../support/helpers/backend/dashboard-harness.js";
import { disposeHttpRouteHarness, harness } from "../../../support/helpers/backend/http-route-harness.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { STARTUP_READ_DEADLINE_MS } from "../../../../src/dashboard/app/startup/first-screen.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-bootstrap.js";
import { active, dashboardServer, never, start } from "./startup-harness.js";

afterEach(disposeHttpRouteHarness);

const served: typeof MOCK_WORKFLOW_COMPOSITION = workflows => ({ ...MOCK_WORKFLOW_COMPOSITION(workflows), useActivityReport: undefined });
const profile = { "/api/v1/profile/state": () => Response.json(active) };
const population = "/api/v1/reports/activity/population";
const wait = { timeout: 5_000, interval: 50 };

async function retryAnalytics(host: HTMLElement) {
  const results = host.querySelector('[aria-label="Analytics results"]');
  assert.ok(results);
  assert.match(results.textContent ?? "", /Could not load Analytics/u);
  const retry = [...results.querySelectorAll("button")].find(button => button.textContent === "Retry");
  assert.ok(retry && !retry.disabled);
  await act(async () => retry.click());
}

it.each(["stalled", "refused"])("keeps a %s population through the first deferred month counts and refreshes on a later change", async outcome => {
  const backend = await harness();
  const stream = Promise.withResolvers<(count?: number) => void>();
  const server = dashboardServer(undefined, stream.resolve);
  const held = Promise.withResolvers<Response>();
  const reads: AbortSignal[] = [];
  const app = await start(profile, (url, init) => {
    if (new URL(url).pathname !== population) return server(url, init);
    assert.ok(init?.signal);
    reads.push(init.signal);
    if (reads.length > 1) return backend.app.request(url, init);
    return outcome === "stalled" ? held.promise : new Response("refused", { status: 503 });
  }, `/?activity=${DAY}..${DAY}`, served);
  try {
    await vi.waitFor(() => assert.equal(reads.length, 1), wait);
    const publish = await stream.promise;
    if (outcome === "refused") await vi.waitFor(() => assert.match(app.firstDashboard(), /Could not load Analytics/u), wait);
    for (const count of [undefined, 3, 3]) {
      await act(async () => publish(count));
      assert.equal(reads.length, 1);
    }
    if (outcome === "stalled") {
      assert.equal(reads[0].aborted, false);
      assert.deepEqual(app.frames, ["loading"]);
      await act(async () => publish(4));
      await vi.waitFor(() => assert.equal(reads.length, 2), wait);
      assert.equal(reads[0].aborted, true);
      await act(async () => held.resolve(new Response("stale", { status: 503 })));
    } else {
      assert.deepEqual(app.frames, ["loading", "dashboard"]);
      await retryAnalytics(app.host);
    }
    await vi.waitFor(() => assert.match(app.host.textContent ?? "", /No runs in this period/u), wait);
    if (outcome === "stalled") assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.equal(reads.length, 2);
    await act(async () => publish(5));
    await vi.waitFor(() => assert.equal(reads.length, 3), wait);
  } finally {
    held.resolve(new Response("closed", { status: 503 }));
    await app.stop();
  }
}, 30_000);

async function popDay(day: string, activity = `${day}..${day}`) {
  await act(async () => {
    window.history.replaceState(window.history.state, "", `/?day=${day}&activity=${activity}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
  });
}

function openingClock() {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  return async (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  };
}

it.each(["history before expiry", "history after expiry", "midnight"])("keeps the original Analytics deadline across hidden %s and retries only the current interval", async change => {
  const backend = await harness();
  const server = dashboardServer();
  const yesterday = "2026-08-02";
  const rollover = change === "midnight";
  const initial = rollover ? yesterday : DAY;
  const current = rollover ? DAY : yesterday;
  const interval = rollover ? "2026-07-28..2026-08-03" : `${current}..${current}`;
  const serverClock = { ...FIXTURE_BOOTSTRAP.serverClock, now: rollover ? "2026-08-03T06:59:45.000Z" : FIXTURE_BOOTSTRAP.serverClock.now };
  const streams: { topic: string | null; signal: AbortSignal }[] = [];
  const reads: string[] = [];
  const hidden: string[] = [];
  const visibility = openingClock();
  const app = await start({ ...profile, "/api/v1/bootstrap": () => Response.json({ ...FIXTURE_BOOTSTRAP, serverClock }) }, (url, init) => {
    const { pathname, searchParams, search } = new URL(url);
    if (pathname !== "/events/v1" && !pathname.startsWith("/api/v1/reports/activity")) return server(url, init);
    if (document.visibilityState === "hidden") hidden.push(pathname);
    if (pathname === "/events/v1") {
      assert.ok(init?.signal);
      streams.push({ topic: searchParams.get("topics"), signal: init.signal });
      return never();
    }
    reads.push(pathname + search);
    return backend.app.request(url, init);
  }, rollover ? "/?activity=" : `/?day=${DAY}&activity=${DAY}..${DAY}`, served);
  try {
    await vi.waitFor(() => {
      assert.ok(app.host.querySelector('[aria-label="Analytics results"]'));
      assert.equal(streams.length, 1);
    }, wait);
    assert.equal(streams[0].topic, `dashboard-day:${initial}`);
    await visibility("hidden");
    await act(async () => vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS / 2));
    if (change === "history before expiry") await popDay(current);
    await act(async () => vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS / 2));
    assert.equal(streams[0].signal.aborted, true);
    if (change === "history after expiry") await popDay(current);
    assert.deepEqual(hidden, []);
    assert.deepEqual(app.frames, ["loading"]);
    await visibility("visible");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), wait);
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /Could not load Analytics/u);
    assert.deepEqual(reads, []);
    assert.deepEqual(streams.map(item => item.topic), [`dashboard-day:${initial}`, `dashboard-day:${current}`]);
    await retryAnalytics(app.host);
    await vi.waitFor(() => assert.match(app.host.textContent ?? "", /No runs in this period/u), wait);
    assert.deepEqual(reads, [`${population}?from=${interval.split("..")[0]}&to=${current}`]);
    await popDay(initial, interval);
    await vi.waitFor(() => assert.equal(streams.length, 3), wait);
    assert.equal(streams[1].signal.aborted, true);
    assert.equal(streams[2].topic, `dashboard-day:${initial}`);
    assert.equal(streams[2].signal.aborted, false);
    assert.equal(reads.length, 1);
  } finally {
    await app.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}, 30_000);
