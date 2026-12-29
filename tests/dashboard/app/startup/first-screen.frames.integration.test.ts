// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { DAY, runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { disposeHttpRouteHarness, harness } from "../../../support/helpers/backend/http-route-harness.js";
import { chatGptStatusFixture } from "../../../support/helpers/chatgpt-status-fixture.js";
import { STARTUP_READ_DEADLINE_MS } from "../../../../src/dashboard/app/startup/first-screen.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-bootstrap.js";
import { FIXTURE_DAY_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { browseResult, selection } from "../../../support/helpers/dashboard/activity-wiring-fixtures.js";
import { ActivityPopulationSelectedRequestSchema } from "../../../../src/models/dashboard/activity.js";
import { parseRoute } from "../../../../src/dashboard/app/navigation/url-state.js";

const ASSISTANT_PROFILE_ID = "00000000-0000-4000-8000-000000000001";
import { active, dashboardServer, delayed, never, READ_DELAY_MS, start } from "./startup-harness.js";

afterEach(disposeHttpRouteHarness);

const servedAnalytics: typeof MOCK_WORKFLOW_COMPOSITION = workflows => ({ ...MOCK_WORKFLOW_COMPOSITION(workflows), useActivityReport: undefined });

async function focusWorkflowMenu(app: ParentNode, toolbar: HTMLElement): Promise<HTMLElement> {
  const trigger = [...app.querySelectorAll<HTMLButtonElement>('[aria-label="Runs history"] button')].find(button => button.textContent === "All workflows");
  assert(trigger);
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown" }));
  });
  const item = document.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]');
  assert(item);
  assert.equal(toolbar.contains(item), false);
  await act(async () => item.focus());
  return item;
}

it("keeps a future cold Failed runs link editable without reading its population", async () => {
  const browse = { metric: "failed", page: 0 };
  const activity = "2026-08-04..2026-08-07";
  const at = `/?settings=activity&activity=${activity}&view=${encodeURIComponent(JSON.stringify({ activityBrowse: browse }))}`;
  const app = await start({ "/api/v1/profile/state": () => Response.json(active) }, dashboardServer(), at, servedAnalytics);
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /Start is after today/u);
    assert.equal(app.paths.some(path => path.startsWith("/api/v1/reports/activity")), false);
    assert.equal(parseRoute(window.location.search).activity, activity);
    assert.deepEqual(parseRoute(window.location.search).view?.activityBrowse, browse);
  } finally { await app.stop(); }
}, 30_000);

it.each([
  ["HTTP 503 refusal", "results", 503],
  ["HTTP 503 refusal with moved focus", "outside", 503],
  ["HTTP 503 refusal with focus on Dates", "toolbar", 503],
  ["malformed successful response", "results", 200],
  ["HTTP 503 refusal with focus in the workflow menu", "menu", 503],
] as const)("reveals a cold Analytics Failed runs link and recovers on Retry after %s", async (_case, moveFocus, status) => {
  const selected = selection(undefined, "2026-08-04");
  assert.ok(selected.report.from > FIXTURE_DAY_WIRE.day);
  const browse = { metric: "failed", page: 0 } as const;
  const activity = `${selected.report.from}..${selected.report.to}`;
  const at = `/?day=${FIXTURE_DAY_WIRE.day}&settings=activity&activity=${activity}&view=${encodeURIComponent(JSON.stringify({ activityBrowse: browse }))}`;
  const serverClock = { ...FIXTURE_BOOTSTRAP.serverClock, now: selected.report.generatedAt };
  const server = dashboardServer();
  const retryResponse = Promise.withResolvers<Response>();
  const populationPath = "/api/v1/reports/activity/population";
  const browsePath = `${populationPath}/selected`;
  const firstResponse = status === 503
    ? Response.json({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Synthetic read failure", retryable: true }, { status })
    : Response.json({});
  let reads = 0;
  const app = await start({ "/api/v1/bootstrap": () => Response.json({ ...FIXTURE_BOOTSTRAP, serverClock }) }, (url, init) => {
    const request = new URL(url);
    if (request.pathname === "/api/v1/profile/state") return Response.json(active);
    if (request.pathname === populationPath) {
      assert.deepEqual([...request.searchParams], [["from", selected.report.from], ["to", selected.report.to]]);
      reads += 1;
      return reads === 1 ? firstResponse : retryResponse.promise;
    }
    if (request.pathname === browsePath) {
      assert.equal(init?.method, "POST");
      assert.equal(request.search, "");
      assert.ok(typeof init?.body === "string");
      const { browse: requested } = ActivityPopulationSelectedRequestSchema.parse(JSON.parse(init.body));
      assert.ok(requested);
      assert.deepEqual(requested, browse);
      return Response.json({ selection: selected, browse: browseResult(selected, requested) });
    }
    return server(url, init);
  }, at, servedAnalytics);
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /Could not load Analytics/u);
    const region = app.host.querySelector<HTMLElement>('[aria-label="Analytics results"]');
    assert.ok(region);
    assert.equal(region.hasAttribute("aria-busy"), false);
    assert.match(region.querySelector('[role="alert"]')?.textContent ?? "", /Could not load Analytics/u);
    assert.doesNotMatch(region.textContent ?? "", /No runs/u);
    assert.equal(reads, 1);
    assert.equal(app.paths.includes(browsePath), false);
    assert.deepEqual(parseRoute(window.location.search).view?.activityBrowse, browse);
    const retry = [...region.querySelectorAll("button")].find(button => button.textContent === "Retry");
    assert.ok(retry);
    const outside = app.host.querySelector<HTMLButtonElement>('button[aria-label="Back to app, Close settings"]');
    assert.ok(outside);
    await act(async () => {
      retry.focus();
      retry.click();
    });
    assert.equal(document.activeElement === region, true);
    assert.equal(region.getAttribute("aria-busy"), "true");
    const period = app.host.querySelector<HTMLButtonElement>('[aria-label="Runs history"] button[aria-label$=" Dates"]');
    assert.ok(period);
    const toolbar = period.closest<HTMLElement>(".ds-toolbar-row");
    assert(toolbar);
    const destination = moveFocus === "menu" ? await focusWorkflowMenu(app.host, toolbar)
      : { toolbar: period, outside, results: region }[moveFocus];
    if (moveFocus !== "menu" && destination !== region) destination.focus();
    assert.equal(document.activeElement === destination, true);
    await act(async () => retryResponse.resolve(Response.json(selected)));
    await vi.waitFor(() => {
      assert.equal(region.hasAttribute("aria-busy"), false);
      assert.ok(region.querySelector('table[aria-label="Failed runs"]')?.textContent?.includes("Person 2"));
    }, { timeout: 10_000, interval: 50 });
    assert.equal(region.querySelector('[role="alert"]') === null, true);
    assert.equal(reads, 2);
    assert.equal(app.paths.filter(path => path === browsePath).length, 1);
    assert.deepEqual(parseRoute(window.location.search).view?.activityBrowse, browse);
    assert.equal(parseRoute(window.location.search).settings, "activity");
    assert.equal(parseRoute(window.location.search).activity, activity);
    assert.equal(parseRoute(window.location.search).day, FIXTURE_DAY_WIRE.day);
    assert.equal(period.isConnected, false);
    if (moveFocus === "menu") assert.equal(destination.isConnected, false);
    assert.equal(document.activeElement === (moveFocus === "outside" ? outside : region), true);
    assert.ok(region.matches('section[tabindex="-1"].ds-focus'));
    const search = region.querySelector<HTMLInputElement>('input[aria-label="Search runs"]');
    assert.ok(search && search.tabIndex === 0 && !search.disabled);
  } finally { await app.stop(); }
}, 30_000);

it("shares one cold population after the opening day while independent Assistant dates load in parallel", async () => {
  const backend = await harness();
  const server = dashboardServer();
  const opening = Promise.withResolvers<void>();
  const activityPeriods = { workflows: `${DAY}..${DAY}`, assistant: "2026-08-01..2026-08-02" };
  const at = `/?activity=${DAY}..${DAY}&view=${encodeURIComponent(JSON.stringify({ activityPeriods }))}`;
  const reads: string[] = [];
  const app = await start({}, async (url, init) => {
    const { pathname, search } = new URL(url);
    if (pathname === "/api/v1/profile/state") return Response.json(active);
    if (url.includes("/events/v1?")) await opening.promise;
    if (pathname.startsWith("/api/v1/reports/activity")) {
      reads.push(pathname + search);
      return backend.app.request(url, init);
    }
    return server(url, init);
  }, at, servedAnalytics);
  try {
    const summary = "/api/v1/reports/activity?from=2026-08-01&to=2026-08-02";
    await vi.waitFor(() => assert.ok(reads.length), { timeout: 10_000, interval: 50 });
    assert.deepEqual(reads, [summary]);
    assert.deepEqual(app.frames, ["loading"]);
    await act(async () => opening.resolve());
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.deepEqual(reads, [summary, `/api/v1/reports/activity/population?from=${DAY}&to=${DAY}`]);
    assert.match(app.firstDashboard(), /No runs in this period/u);
    assert.match(app.firstDashboard(), /No finished runs/u);
    assert.match(app.firstDashboard(), /No assistant use/u);
  } finally {
    opening.resolve();
    await app.stop();
  }
}, 30_000);

it.each(["queue", "inbox"])("refreshes cold Analytics during a stalled %s reset and rejects the superseded population", async source => {
  const backend = await harness();
  const opening = Promise.withResolvers<void>();
  const snapshot = Promise.withResolvers<() => void>();
  const server = dashboardServer(snapshot.resolve);
  const reconnect = Promise.withResolvers<void>();
  const original = Promise.withResolvers<Response>();
  const replacement = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  let streams = 0;
  const composition: typeof servedAnalytics = workflows => source === "queue" ? servedAnalytics(workflows)
    : { ...servedAnalytics(workflows), servedDay: false, harness: undefined };
  const app = await start({ "/api/v1/profile/state": () => Response.json(active) }, async (url, init) => {
    const { pathname, search } = new URL(url);
    if (pathname === "/events/v1") {
      streams += 1;
      await (streams === 1 ? opening.promise : reconnect.promise);
    }
    if (pathname === "/api/v1/reports/activity/population") {
      assert.equal(search, `?from=${DAY}&to=${DAY}`);
      assert.ok(init?.signal);
      signals.push(init.signal);
      if (signals.length === 1) return original.promise;
      await replacement.promise;
      return backend.app.request(url, init);
    }
    return server(url, init);
  }, `/?activity=${DAY}..${DAY}`, composition);
  try {
    await vi.waitFor(() => assert.ok(app.host.querySelector('[aria-label="Analytics results"]')), { timeout: 10_000, interval: 50 });
    assert.equal(signals.length, 0);
    await act(async () => opening.resolve());
    await vi.waitFor(() => assert.equal(signals.length, 1), { timeout: 10_000, interval: 50 });
    const reset = await snapshot.promise;
    await act(async () => reset());
    await vi.waitFor(() => assert.equal(streams, 2), { timeout: 5_000, interval: 50 });
    assert.equal(signals[0].aborted, true);
    await act(async () => original.resolve(new Response("stale", { status: 503 })));
    assert.deepEqual(app.frames, ["loading"]);
    await vi.waitFor(() => assert.equal(signals.length, 2), { timeout: 5_000, interval: 50 });
    await act(async () => replacement.resolve());
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 5_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /No runs in this period/u);
    assert.doesNotMatch(app.firstDashboard(), /Could not load Analytics/u);
    await act(async () => reconnect.resolve());
    await vi.waitFor(() => assert.equal(signals.length, 3), { timeout: 5_000, interval: 50 });
  } finally {
    opening.resolve();
    original.resolve(new Response("closed", { status: 503 }));
    replacement.resolve();
    reconnect.resolve();
    await app.stop();
  }
}, 30_000);

async function beforeOpeningDeadline() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, STARTUP_READ_DEADLINE_MS - 1_000));
  });
}

it("offers Analytics Retry at the shared opening deadline when both the day and population stall", async () => {
  const backend = await harness();
  const server = dashboardServer();
  const population = "/api/v1/reports/activity/population";
  let retrying = false;
  const app = await start({ "/api/v1/profile/state": () => Response.json(active) }, (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === "/events/v1") return never();
    if (pathname === population) return retrying ? backend.app.request(url, init) : never();
    return server(url, init);
  }, `/?activity=${DAY}..${DAY}`, servedAnalytics);
  try {
    await beforeOpeningDeadline();
    assert.ok(app.host.querySelector('[aria-label="Analytics results"]'));
    assert.ok(app.paths.includes("/events/v1"));
    assert.deepEqual(app.frames, ["loading"]);
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 5_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /Could not load Analytics/u);
    assert.equal(app.paths.includes(population), false);
    const results = app.host.querySelector('[aria-label="Analytics results"]');
    assert.ok(results);
    const retry = [...results.querySelectorAll("button")].find(button => button.textContent === "Retry");
    assert.ok(retry);
    retrying = true;
    await act(async () => retry.click());
    await vi.waitFor(() => assert.match(results.textContent ?? "", /No runs in this period/u), { timeout: 5_000, interval: 50 });
    assert.equal(app.paths.filter(path => path === population).length, 1);
    assert.equal(results.querySelector('[role="alert"]') === null, true);
  } finally {
    await app.stop();
  }
}, STARTUP_READ_DEADLINE_MS + 20_000);

async function delayedStart(at: string) {
  const backend = await harness();
  backend.database.authority.runs.enqueue(runRecordOf({ seed: 12, enqueuedAt: `${DAY}T12:00:00.000Z`, displayName: "Startup person" }));
  const server = dashboardServer();
  return start({}, delayed((url, init) => {
    const path = new URL(url).pathname;
    return path === "/api/v1/profile/state" ? Response.json(active) : path.startsWith("/api/v1/reports/activity") ? backend.app.request(url, init) : server(url, init);
  }), at, servedAnalytics);
}

function assertAnalyticsHeader(section: Element, name: string) {
  const header = section.querySelector("header");
  assert.ok(header);
  assert.equal(header.closest('[hidden], [aria-hidden="true"]') === null, true);
  assert.equal(header.querySelector("h2")?.textContent, name === "Runs" ? "Run history" : name);
  assert.equal(header.querySelector('button[aria-haspopup="menu"] [data-analytics-period]')?.textContent, "Aug 3, 2026");
  assert.doesNotMatch(header.textContent ?? "", /More|Custom date/u);
  assert.equal(header.querySelector("fieldset legend")?.textContent, `${name} period`);
  const radios = [...header.querySelectorAll<HTMLInputElement>('fieldset input[type="radio"]')];
  assert.deepEqual(radios.map(input => [input.closest("label")?.textContent, input.value, input.checked, input.matches(":disabled")]), [
    ["7d", "Last 7 days", false, false],
    ["30d", "Last 30 days", false, false],
  ]);
  assert.ok(radios[0].name && radios[0].name === radios[1].name);
  const menus = [...header.querySelectorAll('button[aria-haspopup="menu"]:enabled')].filter(button => button.textContent === "All workflows");
  assert.equal(menus.length, name === "Assistant" ? 0 : 1);
  return radios[0].name;
}

function assertAnalyticsSection(report: Element, name: string) {
  const section = report.querySelector(`section[aria-label="${name === "Runs" ? "Runs history" : name}"]`);
  assert.ok(section);
  const group = assertAnalyticsHeader(section, name);
  const results = section.querySelector(`section[aria-label="${name === "Runs" ? "Analytics" : name} results"]`);
  assert.ok(results);
  assert.equal(results.closest('[hidden], [aria-hidden="true"]') === null, true);
  if (name === "Workflows") assert.equal(results.textContent, "No finished runs in this period");
  if (name === "Assistant") assert.equal(results.textContent, "No assistant use in this period");
  return group;
}

function assertAnalyticsFrame(host: ParentNode) {
  const report = host.querySelector('section[aria-label="Analytics report"]');
  assert.ok(report);
  assert.equal(report.querySelector("h1")?.textContent, "Analytics");
  assert.equal(report.querySelector('[aria-busy="true"], [data-analytics-reading], [role="alert"]') === null, true);
  assert.equal(report.querySelectorAll('input[type="radio"]').length, 6);
  const groups = new Set<string>();
  for (const name of ["Runs", "Workflows", "Assistant"]) {
    groups.add(assertAnalyticsSection(report, name));
  }
  assert.equal(groups.size, 3);
  const grid = report.querySelector('[aria-label="Analytics results"] [role="grid"][aria-label="Runs per day"]');
  assert.ok(grid);
  assert.deepEqual([...grid.querySelectorAll('[role="gridcell"]')].map(cell => cell.getAttribute("aria-label")), ["Mon 3: Done 0 · Failed 0 · Needs attention 0"]);
  const figures = report.querySelectorAll('[aria-label="Analytics results"] dl dt');
  assert.deepEqual([...figures].map(term => [term.textContent, term.nextElementSibling?.textContent]), [
    ["Runs", "0"], ["Done", "0—"], ["Failed", "0—"], ["Needs attention", "0—"], ["Typical time", "—"],
  ]);
}

for (const [page, at, loaded] of [["the queue", "/", "Person Lookup queue"], ["a Settings URL", "/?settings=general", "Prevent sleep while running"],
  ["an Analytics URL", `/?activity=${DAY}..${DAY}`, "Run history"]] as const) {
  it(`goes from the loader straight to the complete dashboard on ${page} when every read takes 2.5 s`, async () => {
    const app = await delayedStart(at);
    let firstFrame: Node | undefined;
    const capture = new MutationObserver(() => {
      if (app.frames.at(-1) !== "dashboard") return;
      firstFrame = app.host.cloneNode(true);
      capture.disconnect();
    });
    try {
      if (page === "an Analytics URL") {
        assert.deepEqual(app.frames, ["loading"]);
        capture.observe(app.host, { childList: true, subtree: true, characterData: true, attributes: true });
      }
      await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 40_000, interval: 50 });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, READ_DELAY_MS * 2)); });
      console.log(`[frames ${at}] ${app.frames.join(" > ")}`);
      assert.deepEqual(app.frames, ["loading", "dashboard"]);
      assert.ok(app.firstDashboard().includes(loaded), `the first revealed frame lacks "${loaded}": ${app.firstDashboard().slice(0, 600)}`);
      assert.doesNotMatch(app.firstDashboard(), /Could(?:n't| not) load/u);
      if (page === "an Analytics URL") {
        assert.ok(firstFrame instanceof HTMLElement);
        assert.equal(firstFrame.textContent, app.firstDashboard());
        assertAnalyticsFrame(firstFrame);
        assertAnalyticsFrame(app.host);
      }
    } finally {
      capture.disconnect();
      await app.stop();
    }
  }, 60_000);
}

it("fails reads still pending at the startup deadline into their notices, then shows the dashboard with no skeleton", async () => {
  const server = dashboardServer();
  const app = await start({}, (url, init) => {
    const path = new URL(url).pathname;
    return path === "/api/v1/profile/state" ? Response.json(active) : url.includes("/events/v1?") || path === "/api/v1/assistant/model-preference" ? never() : server(url, init);
  });
  try {
    await beforeOpeningDeadline();
    assert.deepEqual(app.frames, ["loading"], "the loader holds while reads are pending");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 5_000, interval: 50 });
    console.log(`[frames deadline] ${app.frames.join(" > ")}`);
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    const notices = [...app.host.querySelectorAll('.dashboard-shell [role="alert"]')].map(notice => notice.textContent);
    assert.ok(notices.some(text => /chat history/u.test(text ?? "")), `the assistant shows its notice: ${notices.join(" | ")}`);
    assert.ok(notices.length >= 2, `the queue shows its notice too: ${notices.join(" | ")}`);
  } finally { await app.stop(); }
}, STARTUP_READ_DEADLINE_MS + 20_000);

it("fails a cold General Settings link whose account check stalls at the startup deadline", async () => {
  const server = dashboardServer();
  const connected = chatGptStatusFixture({ state: "connected", name: "Synthetic", email: "synthetic@example.com", expiresAt: "2099-01-01T00:00:00.000Z", planUsage: "enabled" });
  const app = await start({}, (url, init) => {
    const path = new URL(url).pathname;
    return path === "/api/v1/profile/state" ? Response.json(active) : path === "/api/v1/settings/chatgpt-account" ? Response.json(connected)
      : path === "/api/v1/settings/chatgpt-account/check" ? never() : server(url, init);
  }, "/?settings=general");
  try {
    await vi.waitFor(() => assert.ok(app.paths.includes("/api/v1/settings/chatgpt-account/check")), { timeout: 10_000, interval: 50 });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STARTUP_READ_DEADLINE_MS - 1_000)); });
    assert.deepEqual(app.frames, ["loading"], "the loader holds while the account check is pending");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 5_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
  } finally { await app.stop(); }
}, STARTUP_READ_DEADLINE_MS + 20_000);

it("gives a loader that returns for the same profile its own startup deadline", async () => {
  const server = dashboardServer();
  let stalled = false;
  const app = await start({}, (url, init) => new URL(url).pathname === "/api/v1/profile/state" ? Response.json(active)
    : stalled && url.includes("/events/v1?") ? never() : server(url, init));
  const button = (name: string) => [...app.host.querySelectorAll("button")].find(item => item.textContent === name);
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    const entry: unknown = window.history.state;
    await act(async () => { window.history.pushState(entry, "", "/?settings=activity&activityPreview=missing"); window.dispatchEvent(new PopStateEvent("popstate", { state: entry })); });
    await vi.waitFor(() => assert.ok(button("Open dashboard")), { timeout: 5_000, interval: 50 });
    stalled = true;
    const returning = app.frames.length;
    await act(async () => { button("Open dashboard")?.click(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STARTUP_READ_DEADLINE_MS - 1_000)); });
    assert.deepEqual(app.frames.slice(returning), ["loading"], "the returning loader holds while the day stream is pending");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 5_000, interval: 50 });
  } finally { await app.stop(); }
}, STARTUP_READ_DEADLINE_MS + 30_000);

it("fails an account check still pending when the loader returns into General Settings at the new loader's deadline, sending it once", async () => {
  const server = dashboardServer();
  const connected = chatGptStatusFixture({ state: "connected", name: "Synthetic", email: "synthetic@example.com", expiresAt: "2099-01-01T00:00:00.000Z", planUsage: "enabled" });
  const app = await start({}, (url, init) => {
    const path = new URL(url).pathname;
    return path === "/api/v1/profile/state" ? Response.json(active) : path === "/api/v1/settings/chatgpt-account" ? Response.json(connected)
      : path === "/api/v1/settings/chatgpt-account/check" ? never() : server(url, init);
  });
  const go = async (to: string) => {
    const entry: unknown = window.history.state;
    await act(async () => { window.history.pushState(entry, "", to); window.dispatchEvent(new PopStateEvent("popstate", { state: entry })); });
  };
  const checks = () => app.paths.filter(path => path === "/api/v1/settings/chatgpt-account/check").length;
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    await go("/?settings=general");
    await vi.waitFor(() => assert.equal(checks(), 1), { timeout: 5_000, interval: 50 });
    await go("/?settings=activity&activityPreview=missing");
    await vi.waitFor(() => assert.ok([...app.host.querySelectorAll("button")].some(item => item.textContent === "Open dashboard")), { timeout: 5_000, interval: 50 });
    const returning = app.frames.length;
    await go("/?settings=general");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STARTUP_READ_DEADLINE_MS - 1_000)); });
    assert.deepEqual(app.frames.slice(returning), ["loading"], "the returning loader holds while the account check is pending");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 3_000, interval: 50 });
    assert.equal(checks(), 1, "the guarded check is sent once");
  } finally { await app.stop(); }
}, STARTUP_READ_DEADLINE_MS + 30_000);

const servedSessions: typeof MOCK_WORKFLOW_COMPOSITION = workflows => ({ ...MOCK_WORKFLOW_COMPOSITION(workflows), sessionsHarness: undefined });
const sessionsOpen = `&view=${encodeURIComponent(JSON.stringify({ sessions: true }))}`;
for (const [sessions, composition, view] of [["sample", MOCK_WORKFLOW_COMPOSITION, ""], ["served", servedSessions, ""], ["served, expanded", servedSessions, sessionsOpen]] as const)
it(`shows the date recovery, not an endless loader, for a cold link to a future day (${sessions} Sessions)`, async () => {
  const server = dashboardServer();
  const app = await start({}, (url, init) => new URL(url).pathname === "/api/v1/profile/state" ? Response.json(active) : server(url, init), `/?day=2099-01-01${view}`, composition);
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /Choose a valid date/u);
    assert.ok(app.host.querySelector(".dashboard-queue-column .lucide-calendar-days"));
    const bar = app.host.querySelector('[aria-label="Session actions"]')?.textContent ?? "";
    assert.doesNotMatch(bar, /Loading/u, `the Sessions bar is settled: ${bar}`);
    if (view !== "") assert.match(app.host.querySelector('[aria-label="Sessions"]')?.textContent ?? "", /Could not load sessions/u);
  } finally { await app.stop(); }
}, 20_000);

const pressCommandJ = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true }));
for (const [path, before, underLoader] of [["the assistant stays closed", () => {}, () => {}], ["Command+J is pressed under the loader", () => {}, pressCommandJ],
  ["the assistant was open at an earlier sign-in", () => assistantOpen.set(true), () => {}]] as const)
for (const at of ["/", "/?assistantOpen=1"] as const)
it(`shows the dashboard while a startup chat history write is still unanswered, and the write still settles (${path}, ${at})`, async () => {
  const server = dashboardServer();
  let answer: (response: Response) => void = () => {};
  let release: () => void = () => {};
  const dayHeld = new Promise<void>(resolve => { release = resolve; });
  before();
  const app = await start({}, async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/profile/state") return Response.json(active);
    if (path === "/api/v1/assistant/history" && init?.method === "POST") return new Promise<Response>(resolve => { answer = resolve; });
    if (url.includes("/events/v1?")) await dayHeld;
    return server(url, init);
  }, at);
  const assistant = () => app.host.querySelector<HTMLElement>("#hub-shell-assistant");
  try {
    await vi.waitFor(() => assert.ok(app.host.querySelector("[data-startup-loading]") && assistant(), "the hidden shell is mounted under the loader"), { timeout: 10_000, interval: 50 });
    await act(async () => { underLoader(); });
    assert.equal(assistant()?.hidden, true, "the assistant stays closed under the loader");
    await act(async () => { release(); });
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.ok(app.paths.filter(path => path === "/api/v1/assistant/history").length >= 2, "the history read and its create write were sent");
    assert.equal(assistant()?.hidden, true);
    const panelText = () => app.host.querySelector('[aria-label="Assistant panel"]')?.textContent ?? "";
    assert.doesNotMatch(panelText(), /chat history/u, "the write is still pending, not expired as a read failure");
    await act(async () => { answer(new Response("refused", { status: 500 })); });
    await vi.waitFor(() => assert.match(panelText(), /Could not load chat history/u), { timeout: 5_000, interval: 50 });
    await act(async () => { pressCommandJ(); });
    assert.equal(assistant()?.hidden, false, "Command+J opens the assistant once the dashboard shows");
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
  } finally { await app.stop(); release(); act(() => assistantOpen.set(false)); }
}, 20_000);

it("opens Search from a cold link or its shortcut only once the dashboard shows", async () => {
  const app = await delayedStart(`/?view=${encodeURIComponent(JSON.stringify({ search: true }))}`);
  const dialogs: number[] = [];
  const watcher = new MutationObserver(() => { if (app.host.querySelector("[data-startup-loading]")) dialogs.push(document.querySelectorAll('[role="dialog"]').length); });
  watcher.observe(document.body, { childList: true, subtree: true });
  try {
    await vi.waitFor(() => assert.ok(app.host.querySelector("[data-startup-loading]") && app.host.querySelector(".rail-search"), "the hidden shell is mounted under the loader"), { timeout: 20_000, interval: 50 });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true })); });
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 0, "the shortcut opens nothing under the loader");
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 40_000, interval: 50 });
    watcher.disconnect();
    assert.ok(dialogs.length > 0 && dialogs.every(count => count === 0), "no dialog while the loader is up");
    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      assert.match(dialog?.textContent ?? "", /Search Relay/u);
      assert.ok(dialog?.contains(document.activeElement), "focus is inside Search");
    }, { timeout: 10_000, interval: 50 });
  } finally { watcher.disconnect(); await app.stop(); }
}, 60_000);

it("ends a bootstrap read that never answers in the Reload notice", async () => {
  const server = dashboardServer();
  const app = await start({}, (url, init) => {
    const path = new URL(url).pathname;
    return path === "/api/v1/profile/state" ? Response.json(active) : path === "/api/v1/bootstrap" ? never() : server(url, init);
  });
  try {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STARTUP_READ_DEADLINE_MS - 1_000)); });
    assert.deepEqual(app.frames, ["loading"], "the loader holds while bootstrap is pending");
    await vi.waitFor(() => assert.match(app.host.textContent ?? "", /Could not start Relay/u), { timeout: 5_000, interval: 50 });
    assert.equal(app.host.querySelector("[data-startup-loading]") === null, true);
    assert.ok(app.host.querySelector('button')?.textContent?.includes("Reload"));
  } finally { await app.stop(); }
}, STARTUP_READ_DEADLINE_MS + 20_000);

it("shows the unsaved chat history notice, not a skeleton, when an old history import is refused", async () => {
  const chat = "00000000-0000-4000-8000-0000000000c1";
  sessionStorage.setItem(`relay-assistant-history:${ASSISTANT_PROFILE_ID}`, JSON.stringify({ format: 1, profileId: ASSISTANT_PROFILE_ID,
    chats: [{ id: chat, title: "Old chat", minutes: 0, group: "Today" }], transcripts: {} }));
  const server = dashboardServer();
  const connected = chatGptStatusFixture({ state: "connected", name: "Synthetic", email: "synthetic@example.com", expiresAt: "2099-01-01T00:00:00.000Z", planUsage: "enabled" });
  const app = await start({}, (url, init) => {
    const path = new URL(url).pathname;
    return path === "/api/v1/profile/state" ? Response.json(active)
      : path === "/api/v1/settings/chatgpt-account" || path === "/api/v1/settings/chatgpt-account/check" ? Response.json(connected)
      : path === "/api/v1/assistant/history" && init?.method === "POST" ? new Response("refused", { status: 500 }) : server(url, init);
  });
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    const panel = app.host.querySelector('[aria-label="Relay assistant"]');
    assert.equal(panel?.querySelector(".hub-chat-notice-copy")?.getAttribute("data-hover-label"), "Chat not saved. Sending is paused.", panel?.textContent ?? "no panel");
    assert.equal(panel?.querySelector("[data-slot='skeleton']") === null, true);
    assert.equal(panel?.querySelector<HTMLButtonElement>('button.hub-chat-title')?.disabled, true);
  } finally { await app.stop(); sessionStorage.clear(); }
}, 20_000);

it("opens Add workers from a cold link only once the dashboard shows, with focus inside it", async () => {
  const app = await delayedStart(`/?view=${encodeURIComponent(JSON.stringify({ addWorkers: true }))}`);
  const dialogs: number[] = [];
  const watcher = new MutationObserver(() => { if (app.host.querySelector("[data-startup-loading]")) dialogs.push(document.querySelectorAll('[role="dialog"]').length); });
  watcher.observe(document.body, { childList: true, subtree: true });
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 40_000, interval: 50 });
    watcher.disconnect();
    assert.ok(dialogs.length > 0 && dialogs.every(count => count === 0), "no dialog while the loader is up");
    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      assert.match(dialog?.textContent ?? "", /Add workers/u);
      assert.ok(dialog?.contains(document.activeElement), "focus is inside Add workers");
    }, { timeout: 10_000, interval: 50 });
  } finally { watcher.disconnect(); await app.stop(); }
}, 60_000);

it("opens Start run from a cold link only once the dashboard shows, with focus inside it", async () => {
  const app = await delayedStart("/?start=1");
  const dialogs: number[] = [];
  const watcher = new MutationObserver(() => { if (app.host.querySelector("[data-startup-loading]")) dialogs.push(document.querySelectorAll('[role="dialog"]').length); });
  watcher.observe(document.body, { childList: true, subtree: true });
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 40_000, interval: 50 });
    watcher.disconnect();
    assert.ok(dialogs.length > 0 && dialogs.every(count => count === 0), "no dialog while the loader is up");
    await vi.waitFor(() => assert.ok(document.querySelector('[role="dialog"]')?.contains(document.activeElement), "focus is inside Start run"), { timeout: 10_000, interval: 50 });
  } finally { watcher.disconnect(); await app.stop(); }
}, 60_000);
