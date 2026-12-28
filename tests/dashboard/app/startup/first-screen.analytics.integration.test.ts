// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { DAY } from "../../../support/helpers/backend/dashboard-harness.js";
import { disposeHttpRouteHarness, harness } from "../../../support/helpers/backend/http-route-harness.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { resolveDateSelection } from "../../../../src/dashboard/app/navigation/date-state-model.js";
import { parseRoute } from "../../../../src/dashboard/app/navigation/url-state.js";
import { STARTUP_READ_DEADLINE_MS } from "../../../../src/dashboard/app/startup/first-screen.js";
import { LocalDateSchema } from "../../../../src/rules/identity/ids.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-bootstrap.js";
import { active, dashboardServer, never, start } from "./startup-harness.js";

afterEach(disposeHttpRouteHarness);

const served: typeof MOCK_WORKFLOW_COMPOSITION = workflows => ({ ...MOCK_WORKFLOW_COMPOSITION(workflows), useActivityReport: undefined });
const profile = { "/api/v1/profile/state": () => Response.json(active) };
const population = "/api/v1/reports/activity/population";
const wait = { timeout: 5_000, interval: 50 };

async function retryAnalytics(host: HTMLElement, name = "Analytics") {
  const results = host.querySelector(`[aria-label="${name} results"]`);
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

async function popDay(day: string, activity = `${day}..${day}`, view = "") {
  await act(async () => {
    window.history.replaceState(window.history.state, "", `/?day=${day}&activity=${activity}${view}`);
    const state: unknown = window.history.state;
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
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

it.each([
  ["history", "before"], ["history", "during"], ["midnight", "before"], ["midnight", "during"],
])("keeps expired shared and independent Analytics reads through the hidden %s snapshot %s Retry", async (change, arrival) => {
  const backend = await harness();
  const rollover = change === "midnight";
  const current = rollover ? DAY : "2026-08-02";
  const interval = rollover ? "" : `${current}..${current}`;
  const activityPeriods = { workflows: interval, assistant: `2026-08-01..${current}` };
  const view = `&view=${encodeURIComponent(JSON.stringify({ activityPeriods }))}`;
  const serverClock = rollover ? { ...FIXTURE_BOOTSTRAP.serverClock, now: "2026-08-03T06:59:45.000Z" } : FIXTURE_BOOTSTRAP.serverClock;
  const visibility = openingClock();
  const opening = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const counts = Promise.withResolvers<(count: number) => void>();
  const server = dashboardServer(undefined, counts.resolve, LocalDateSchema.parse(current));
  const streams: string[] = [];
  const reads: string[] = [];
  const signals: AbortSignal[] = [];
  const app = await start({ ...profile, "/api/v1/bootstrap": () => Response.json({ ...FIXTURE_BOOTSTRAP, serverClock }) }, async (url, init) => {
    const { pathname, search, searchParams } = new URL(url);
    if (pathname === "/events/v1") {
      streams.push(searchParams.get("topics") ?? "");
      if (streams.length === 1) return never();
      await opening.promise;
    }
    if (!pathname.startsWith("/api/v1/reports/activity")) return server(url, init);
    reads.push(pathname + search);
    assert.ok(init?.signal);
    signals.push(init.signal);
    await release.promise;
    return backend.app.request(url, init);
  }, rollover ? `/?activity=${view}` : `/?day=${DAY}&activity=${DAY}..${DAY}`, served);
  try {
    await vi.waitFor(() => assert.ok(app.host.querySelector('[aria-label="Analytics results"]') && streams.length === 1), wait);
    await visibility("hidden");
    await act(async () => vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS));
    if (!rollover) await popDay(current, interval, view);
    assert.deepEqual(app.frames, ["loading"]);
    assert.equal(streams.length, 1);
    await visibility("visible");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), wait);
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /shared with Runs/u);
    assert.deepEqual(streams, [`dashboard-day:${rollover ? "2026-08-02" : DAY}`, `dashboard-day:${current}`]);
    assert.deepEqual(reads, []);
    if (arrival === "before") await act(async () => opening.resolve());
    assert.deepEqual(reads, []);
    await retryAnalytics(app.host);
    await retryAnalytics(app.host, "Assistant");
    const expected = [`${population}?from=${rollover ? "2026-07-28" : current}&to=${current}`, `/api/v1/reports/activity?from=2026-08-01&to=${current}`];
    assert.deepEqual(reads, expected);
    if (arrival === "during") await act(async () => opening.resolve());
    const publish = await counts.promise;
    await act(async () => publish(3));
    assert.deepEqual(reads, expected);
    assert.deepEqual(signals.map(signal => signal.aborted), [false, false]);
    await act(async () => release.resolve());
    await vi.waitFor(() => {
      assert.match(app.host.textContent ?? "", /No runs in this period/u);
      assert.match(app.host.textContent ?? "", /No finished runs/u);
      assert.match(app.host.textContent ?? "", /No assistant use/u);
    }, wait);
    assert.deepEqual(reads, expected);
    await act(async () => publish(4));
    await vi.waitFor(() => assert.equal(reads.length, 4), wait);
    assert.deepEqual(reads.slice(2).sort(), expected.sort());
  } finally {
    opening.resolve();
    release.resolve();
    await app.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}, 30_000);

function predictedOpening(backend: Awaited<ReturnType<typeof harness>>, current = DAY, suffix = "") {
  const bootstrap = Promise.withResolvers<Response>();
  const streams: { topic: string | null; signal: AbortSignal }[] = [];
  const predict = vi.fn(() => {
    const route = parseRoute(window.location.search);
    const selection = resolveDateSelection(route.day, DAY);
    return route.run === undefined && selection.state === "valid" ? selection.day : undefined;
  });
  const stale = Promise.withResolvers<() => void>();
  const old = dashboardServer(stale.resolve);
  const server = dashboardServer(undefined, undefined, LocalDateSchema.parse(current));
  const launch = { at: `/?day=${DAY}&activity=${DAY}..${DAY}${suffix}`, prestartDay: predict };
  let bootstrapSent = false;
  const open = () => start({ ...profile, "/api/v1/bootstrap": () => bootstrap.promise }, (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.startsWith("/api/v1/reports/activity")) return backend.app.request(url, init);
    if (pathname !== "/events/v1") return server(url, init);
    assert.ok(init?.signal);
    streams.push({ topic: searchParams.get("topics"), signal: init.signal });
    if (streams.length === 1 && document.visibilityState === "visible" && !bootstrapSent) return old(url);
    return server(url, init);
  }, launch, served);
  const release = async () => {
    bootstrapSent = true;
    await act(async () => bootstrap.resolve(Response.json(FIXTURE_BOOTSTRAP)));
  };
  return { open, streams, predict, release, stale };
}

it.each(["hidden launch", "same day", "replacement after expiry"])("owns only the visible Analytics day stream after %s", async scenario => {
  const backend = await harness();
  const visibility = openingClock();
  const hidden = scenario === "hidden launch";
  const replace = scenario === "replacement after expiry";
  const current = replace ? "2026-08-02" : DAY;
  if (hidden) await visibility("hidden");
  const opening = predictedOpening(backend, current);
  const { streams, predict, release, stale } = opening;
  const app = await opening.open();
  try {
    await vi.waitFor(() => assert.ok(app.paths.includes("/api/v1/bootstrap")), wait);
    assert.equal(predict.mock.calls.length, hidden ? 0 : 1);
    assert.equal(streams.length, hidden ? 0 : 1);
    if (!hidden) {
      assert.equal(streams[0].signal.aborted, false);
      await visibility("hidden");
      assert.equal(streams[0].signal.aborted, true);
    }
    await release();
    await vi.waitFor(() => assert.ok(app.host.querySelector('[aria-label="Analytics results"]')), wait);
    if (replace) {
      await act(async () => vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS));
      await popDay(current);
    }
    assert.equal(streams.length, hidden ? 0 : 1);
    await visibility("visible");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), wait);
    if (!hidden) {
      const reset = await stale.promise;
      await act(async () => reset());
    }
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), replace ? /Could not load Analytics/u : /No runs in this period/u);
    assert.deepEqual(streams.map(stream => stream.topic), [...(hidden ? [] : [`dashboard-day:${DAY}`]), `dashboard-day:${current}`]);
    assert.deepEqual(streams.map(stream => stream.signal.aborted), hidden ? [false] : [true, false]);
  } finally {
    await app.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
  assert.ok(streams.every(stream => stream.signal.aborted));
}, 30_000);

it("releases an unclaimed prediction on teardown but hands a visible opening its buffered snapshot", async () => {
  const backend = await harness();
  const visibility = openingClock();
  try {
    const abandoned = predictedOpening(backend);
    const first = await abandoned.open();
    try {
      await vi.waitFor(() => assert.equal(abandoned.streams.length, 1), wait);
    } finally { await first.stop(); }
    assert.equal(abandoned.streams[0].signal.aborted, true);
    await abandoned.release();
    assert.equal(abandoned.streams.length, 1);
    const warm = predictedOpening(backend);
    const app = await warm.open();
    try {
      await vi.waitFor(() => assert.equal(warm.streams.length, 1), wait);
      assert.deepEqual(app.frames, ["loading"]);
      await warm.release();
      await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), wait);
      assert.match(app.firstDashboard(), /No runs in this period/u);
      await visibility("hidden");
      await act(async () => vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS));
      assert.deepEqual(warm.streams.map(stream => stream.signal.aborted), [false]);
      assert.deepEqual(app.frames, ["loading", "dashboard"]);
    } finally { await app.stop(); }
    assert.equal(warm.streams[0].signal.aborted, true);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}, 30_000);

it("expires a visible prediction when a successful bootstrap has no workspace to claim it", async () => {
  const opening = predictedOpening(await harness(), DAY, "&view=bad");
  openingClock();
  const app = await opening.open();
  try {
    await vi.waitFor(() => assert.equal(opening.streams.length, 1), wait);
    await opening.release();
    assert.match(app.host.textContent ?? "", /Invalid navigation link/u);
    await act(async () => vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS));
    assert.deepEqual(opening.streams.map(stream => stream.signal.aborted), [true]);
  } finally {
    await app.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}, 30_000);
