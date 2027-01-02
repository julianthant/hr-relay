// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler, useState } from "react";
import { afterEach, it, vi } from "vitest";
import { DateCheckNotice } from "../../../../src/dashboard/app/connection-notices.js";
import { ViewNavigationContext, type ViewNavigation, type ViewRoute } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { dropKeptResults } from "../../../../src/dashboard/state/async-resource.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { changeRunData } from "../../../support/helpers/dashboard/activity-wiring-fixtures.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { chooseRecordDates, typeRecordDate } from "../../../support/helpers/dashboard/records-dates.js";
import { ActivityPopulationSelectedRequestSchema } from "../../../../src/models/dashboard/activity.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { analyticsPeriodLabel, shiftDate } from "../../../../src/dashboard/surfaces/activity/analytics-model.js";
import { EXECUTOR_EID } from "../../../support/helpers/executor-sessions.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(world.cleanup, 60_000);

function section(name: string) {
  const node = document.querySelector<HTMLElement>(`section[aria-label="${name}"]`);
  assert.ok(node, name);
  return node;
}

async function choose(name: string, days: number) {
  const radio = section(name).querySelector<HTMLInputElement>(`input[value="Last ${days} days"]`);
  assert.ok(radio);
  await act(async () => {
    radio.focus();
    radio.click();
  });
  assert.ok(radio.checked && radio.matches(":focus"));
}

it("shares one pending week across sections and reads only distinct Pacific periods across DST", async () => {
  const relay = await world.open(undefined, "2026-03-10T06:59:00.000Z");
  const reads: string[] = [];
  const release = Promise.withResolvers<void>();
  let received = 0;
  let first: AbortSignal | null | undefined;
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const report = pathname.startsWith("/api/v1/reports/activity");
    if (report) {
      reads.push([pathname.split("/").at(-1), searchParams.get("from"), searchParams.get("to")].join(" "));
      if (reads.length === 1) {
        first = init?.signal;
        await release.promise;
      }
    }
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    const response = await fetch(url, { ...init, headers });
    if (report && response.ok) received += 1;
    return response;
  } });
  await client.readProfileSession();
  await client.bootstrap();
  function Page() {
    const [range, onRange] = useState("");
    return createElement(ActivityReport, { client, today: "2026-03-09", range, onRange });
  }
  try {
    await screen.mountSurface(client, createElement(TooltipProvider, null, createElement(Page)));
    await relay.waitFor(() => reads.length || undefined, "shared week");
    for (const name of ["Runs history", "Workflows", "Assistant"]) {
      const header = section(name).querySelector("header");
      assert.ok(header);
      assert.equal(header.querySelector('button[aria-haspopup="menu"] [data-analytics-period]')?.textContent, "Mar 3 – 9, 2026");
      assert.deepEqual([...header.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map(input => input.value), ["Last 7 days", "Last 30 days"]);
      assert.doesNotMatch(section(name).textContent ?? "", /More/u);
    }
    await choose("Runs history", 30);
    await relay.waitFor(() => section("Runs history").textContent?.includes("No runs in this period") || undefined, "month");
    assert.equal(first?.aborted, false);
    release.resolve();
    await relay.waitFor(() => section("Assistant").textContent?.includes("No assistant use") || undefined, "week");
    assert.match(section("Workflows").textContent ?? "", /No finished runs/);
    await choose("Workflows", 30);
    const weekSummary = weekRead.replace("population", "activity");
    await relay.waitFor(() => reads.length === 3 && received === 3 && section("Assistant").textContent?.includes("No assistant use") || undefined, "separate week summary");
    await act(async () => changeRunData(client, "2026-02-07"));
    assert.deepEqual(reads, [weekRead, monthRead, weekSummary]);
    await act(async () => changeRunData(client, "2026-03-09"));
    await relay.waitFor(() => reads.length === 5 && received === 5 && !document.querySelector('[aria-label="Analytics report"] [aria-busy="true"]') || undefined, "overlapping refresh");
    assert.deepEqual(reads.slice(3).sort(), [weekSummary, monthRead]);
    await choose("Assistant", 30);
    assert.equal(reads.length, 5);
    await chooseRecordDates(section("Assistant"), "Last 90 days");
    await relay.waitFor(() => reads.length === 6 && received === 6 && !section("Assistant").querySelector("[aria-busy=true]") || undefined, "usage");
    assert.equal(reads[5], "activity 2025-12-10 2026-03-09");
    assert.equal(section("Assistant").querySelector("input:checked") === null, true);
    assert.equal(section("Runs history").querySelector<HTMLInputElement>("input:checked")?.value, "Last 30 days");
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    release.resolve();
    await screen.dispose();
  }
}, 180_000);

it("exports all Runs while a filtered workflow opens its own month and returns to both periods", async () => {
  const relay = await world.open();
  const runId = await relay.start("person-lookup", { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID });
  await relay.ends(runId, "done");
  const exports: string[] = [];
  const selections: { from: string; browse: unknown }[] = [];
  const refresh = Promise.withResolvers<void>();
  const refreshing: string[] = [];
  let resetting = false;
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const request = new URL(url);
    if (resetting && request.pathname.endsWith("/population")) {
      refreshing.push(request.searchParams.get("from") ?? "");
      await refresh.promise;
    }
    if (request.pathname.endsWith("population.csv")) exports.push(request.searchParams.get("from") ?? "");
    if (request.pathname.endsWith("population/selected")) {
      const body = init?.body;
      assert.ok(typeof body === "string", "Expected a JSON string for the selected population");
      const input = ActivityPopulationSelectedRequestSchema.parse(JSON.parse(body));
      selections.push({ from: input.from, browse: input.browse });
    }
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    return fetch(url, { ...init, headers });
  } });
  await client.readProfileSession();
  const today = searchPartitionDay(new Date((await client.bootstrap()).serverClock.now));
  const downloads: string[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  });
  const createDescriptor = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  URL.createObjectURL = () => "blob:synthetic";
  URL.revokeObjectURL = () => undefined;
  try {
    function Page() {
      const [range, onRange] = useState("");
      return createElement(ActivityReport, { client, today, range, onRange });
    }
    const page = createElement(Page);
    await screen.mountSurface(client, createElement(TooltipProvider, null, page));
    const workflows = section("Workflows");
    await relay.waitFor(() => workflows.querySelector("table"), "workflow totals");
    await choose("Workflows", 30);
    await relay.waitFor(() => workflows.querySelector("[aria-busy=true]") ? undefined : workflows.querySelector("table"), "workflow month");
    const filter = buttonsIn(workflows).find(button => button.textContent === "All workflows");
    assert.ok(filter);
    await act(async () => filter.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })));
    const option = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === "Person Lookup");
    assert.ok(option);
    await act(async () => option.click());
    assert.equal(workflows.querySelector("tbody td:nth-child(3)")?.textContent, "1");
    assert.equal(section("Runs history").querySelector("dl dd span")?.textContent, "1");
    assert.ok(buttonsIn(section("Runs history")).some(button => button.textContent === "All workflows"));
    const download = buttonsIn(document).find(button => button.textContent === "Export");
    assert.ok(download);
    await chooseRecordDates(section("Assistant"), "Last 90 days");
    await relay.waitFor(() => section("Assistant").textContent?.includes("No assistant use") || undefined, "distinct usage");
    await choose("Assistant", 30);
    assert.equal(download.getAttribute("aria-disabled"), null);
    const runs = section("Runs history");
    const cell = runs.querySelector<HTMLElement>('figure[aria-label="Runs per day"] [role="gridcell"]');
    assert.ok(cell);
    const runsPeriod = () => runs.querySelector("[data-analytics-period]")?.textContent;
    const week = analyticsPeriodLabel({ from: shiftDate(today, -6), to: today });
    await act(async () => cell.focus());
    assert.equal(runsPeriod(), analyticsPeriodLabel({ from: shiftDate(today, -6), to: shiftDate(today, -6) }));
    resetting = true;
    await act(async () => dropKeptResults(client));
    assert.equal(runsPeriod(), week);
    assert.equal(download.getAttribute("aria-disabled"), "true");
    await act(async () => download.click());
    assert.deepEqual(exports, []);
    await relay.waitFor(() => refreshing.length === 2 || undefined, "both displayed populations refresh");
    assert.deepEqual(refreshing.sort(), [shiftDate(today, -29), shiftDate(today, -6)].sort());
    resetting = false;
    refresh.resolve();
    await relay.waitFor(() => download.getAttribute("aria-disabled") === null || undefined, "fresh CSV authority");
    assert.equal(runsPeriod(), week);
    const freshCell = runs.querySelector<HTMLElement>('figure[aria-label="Runs per day"] [role="gridcell"]');
    assert.ok(freshCell);
    assert.equal(runs.querySelectorAll('figure[aria-label="Runs per day"] [role="gridcell"][tabindex="0"]').length, 1);
    assert.equal(freshCell.tabIndex, 0);
    await act(async () => {
      freshCell.focus();
      freshCell.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    assert.ok(document.activeElement === freshCell.nextElementSibling);
    assert.equal(freshCell.nextElementSibling?.getAttribute("aria-selected"), "true");
    await act(async () => freshCell.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
    assert.equal(freshCell.getAttribute("aria-selected"), "true");
    await act(async () => download.click());
    await relay.waitFor(() => downloads.length || undefined, "complete CSV");
    assert.deepEqual(exports, [shiftDate(today, -6)]);
    assert.deepEqual(downloads, [`activity-${shiftDate(today, -6)}_${today}.csv`]);
    const monthLabel = workflows.querySelector("[data-analytics-period]")?.textContent;
    assert.ok(monthLabel);
    const expand = workflows.querySelector<HTMLButtonElement>("tbody button");
    assert.ok(expand);
    await act(async () => expand.click());
    const open = buttonsIn(workflows).find(button => button.textContent === "Open runs");
    assert.ok(open);
    await act(async () => open.click());
    await relay.waitFor(() => document.querySelector('[aria-label="Analytics runs"] tbody tr'), "matching runs");
    const from = shiftDate(today, -29);
    const browse = { workflow: "person-lookup", metric: "completed", page: 0 };
    assert.deepEqual(selections, [{ from, browse }]);
    const period = () => section("Analytics report").querySelector("[data-analytics-period]")?.textContent;
    assert.equal(period(), monthLabel);
    const run = document.querySelector<HTMLAnchorElement>('a[aria-label^="Open run for"]');
    assert.ok(run);
    await act(async () => run.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    await relay.waitFor(() => document.querySelector('[aria-label="Selected run logs"]'), "run detail");
    assert.equal(period(), monthLabel);
    assert.deepEqual(selections, [{ from, browse }, { from, browse: { ...browse, run: runId } }]);
    const list = buttonsIn(section("Analytics report")).find(button => button.textContent === "Person Lookup · done runs");
    assert.ok(list);
    await act(async () => list.click());
    await relay.waitFor(() => document.querySelector('[aria-label="Analytics runs"] tbody tr'), "restored runs");
    assert.equal(period(), monthLabel);
    const back = buttonsIn(document).find(button => button.textContent === "Analytics");
    assert.ok(back);
    await act(async () => back.click());
    assert.equal(section("Workflows").querySelector<HTMLInputElement>("input:checked")?.value, "Last 30 days");
    assert.equal(section("Runs history").querySelector<HTMLInputElement>("input:checked")?.value, "Last 7 days");
    await relay.waitFor(() => buttonsIn(section("Workflows")).find(button => button.textContent === "Person Lookup"), "restored workflow filter");
    assert.deepEqual(relay.stored.runs(), [{ runId, state: "terminal", outcome: "done" }]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    refresh.resolve();
    click.mockRestore();
    if (createDescriptor) Object.defineProperty(URL, "createObjectURL", createDescriptor);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (revokeDescriptor) Object.defineProperty(URL, "revokeObjectURL", revokeDescriptor);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
    await screen.dispose();
  }
}, 180_000);

it.each(["pending", "failed"] as const)("holds only the default dates while the clock check is %s", async checking => {
  try {
    const { relay, reads } = await routedAnalytics({ activityPeriods: { workflows: "2026-02-08..2026-03-09", assistant: "" } }, false, checking);
    await relay.waitFor(() => section("Workflows").textContent?.includes("No finished runs") || undefined, "fixed month");
    assert.ok(document.querySelector('[aria-label="Runs history"]') === null);
    assert.ok(document.querySelector('[aria-label="Assistant"]') === null);
    assert.deepEqual(reads, [monthRead]);
    if (checking === "failed") {
      const retries = buttonsIn(document).filter(button => (button.getAttribute("aria-label") ?? button.textContent) === "Retry");
      assert.equal(retries.length, 1);
      await act(async () => retries[0].click());
      await relay.waitFor(() => section("Assistant").textContent?.includes("No assistant use") || undefined, "date retry");
      assert.deepEqual(reads, [monthRead, weekRead]);
    }
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);

async function routedAnalytics(view: ViewRoute, refuseMonth = false, initialCheck?: "pending" | "failed", pending?: (pathname: string) => Promise<Response | void>) {
  const relay = await world.open(undefined, "2026-03-10T06:59:00.000Z");
  const reads: string[] = [];
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.startsWith("/api/v1/reports/activity")) {
      const from = searchParams.get("from");
      reads.push([pathname.split("/").at(-1), from, searchParams.get("to")].join(" "));
      if (pending && reads.length > 1) {
        const response = await pending(pathname);
        if (response) return response;
      }
      if (refuseMonth && from === "2026-02-08") {
        refuseMonth = false;
        return Response.json({}, { status: 503 });
      }
    }
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    return fetch(url, { ...init, headers });
  } });
  await client.readProfileSession();
  await client.bootstrap();
  function Page() {
    const [range, setRange] = useState("");
    const [current, setView] = useState(view);
    const [checking, setChecking] = useState(initialCheck);
    const navigation: ViewNavigation = { view: current, start: false, setStart() {}, update: patch => setView({ ...current, ...patch }) };
    return createElement(ViewNavigationContext.Provider, { value: navigation }, createElement(ActivityReport, {
      client, today: "2026-03-09", range, routed: true,
      hold: checking && createElement(DateCheckNotice, { failed: checking === "failed", retry: () => setChecking(undefined) }),
      onRange(next, activityPeriods) {
        setRange(next);
        setView({ activityPeriods });
      },
    }));
  }
  const mount = (onRender: () => void = () => undefined) => screen.mountSurface(client,
    createElement(Profiler, { id: "Analytics", onRender }, createElement(TooltipProvider, null, createElement(Page))));
  await mount();
  return { relay, reads, client, mount };
}

const weekRead = "population 2026-03-03 2026-03-09";
const monthRead = "population 2026-02-08 2026-03-09";
function bounds(name: string) {
  const fields = [...section(name).querySelectorAll('[aria-label="Custom dates"] .ds-date-picker')];
  assert.deepEqual(fields.map(field => field.querySelector(".ds-date-label")?.textContent), ["Start", "End"]);
  return fields.map(field => {
    const parts = [...field.querySelectorAll('[role="spinbutton"]')];
    assert.deepEqual(parts.map(part => part.getAttribute("data-type")), ["month", "day", "year"]);
    const [month, day, year] = parts.map(part => part.textContent);
    return `${year}-${month}-${day}`;
  });
}

it("keeps future section bounds off the wire and a manual invalid Runs draft over its labelled week", async () => {
  try {
    const { relay, reads } = await routedAnalytics({ activityPeriods: { workflows: "2026-03-04..2026-03-11", assistant: "2026-03-12..2026-03-13" } });
    const runs = section("Runs history");
    await relay.waitFor(() => runs.textContent?.includes("No runs in this period") || undefined, "week");
    assert.deepEqual(reads, [weekRead]);
    assert.deepEqual(bounds("Workflows"), ["2026-03-04", "2026-03-11"]);
    assert.deepEqual(bounds("Assistant"), ["2026-03-12", "2026-03-13"]);
    assert.match(section("Workflows").textContent ?? "", /End is after today/);
    assert.match(section("Assistant").textContent ?? "", /Start is after today/);
    await chooseRecordDates(runs, "Custom date");
    await typeRecordDate(runs, 1, ["1", "2"]);
    await choose("Workflows", 30);
    await relay.waitFor(() => section("Workflows").textContent?.includes("No finished runs") || undefined, "corrected month");
    assert.deepEqual(bounds("Assistant"), ["2026-03-12", "2026-03-13"]);
    await choose("Assistant", 7);
    assert.deepEqual(bounds("Runs history"), ["2026-03-12", "2026-03-09"]);
    assert.match(runs.textContent ?? "", /Start is after today/);
    assert.equal(runs.querySelector("[data-analytics-period]")?.textContent, "Mar 3 – 9, 2026");
    assert.match(section("Analytics report").textContent ?? "", /Full report · All workflows · Mar 3 – 9, 2026/);
    assert.match(section("Assistant").textContent ?? "", /No assistant use/);
    assert.deepEqual(reads, [weekRead, monthRead]);
    await chooseRecordDates(runs, "Last 90 days");
    await relay.waitFor(() => runs.textContent?.includes("Dec 10, 2025 – Mar 9, 2026") || undefined, "cross-year report");
    assert.equal(runs.querySelector("[data-analytics-period]")?.textContent, "Dec 10, 2025 – Mar 9, 2026");
    assert.match(section("Analytics report").textContent ?? "", /Full report · All workflows · Dec 10, 2025 – Mar 9, 2026/);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);

it("refuses a future Workflows drill origin before any read and corrects only its month", async () => {
  try {
    const { relay, reads } = await routedAnalytics({
      activityOrigin: { section: "Workflows", period: "2026-03-01..2026-03-10" }, activityBrowse: { metric: "completed", page: 0 },
    });
    assert.deepEqual(reads, []);
    assert.deepEqual(bounds("Runs history"), ["2026-03-01", "2026-03-10"]);
    assert.match(section("Runs history").textContent ?? "", /End is after today/);
    const month = section("Runs history").querySelector<HTMLInputElement>('input[value="Last 30 days"]');
    assert.ok(month);
    await act(async () => month.click());
    await relay.waitFor(() => section("Workflows").textContent?.includes("No finished runs") && section("Assistant").textContent?.includes("No assistant use") || undefined, "summary");
    assert.equal(section("Workflows").querySelector<HTMLInputElement>("input:checked")?.value, "Last 30 days");
    assert.equal(section("Runs history").querySelector<HTMLInputElement>("input:checked")?.value, "Last 7 days");
    assert.deepEqual(reads.sort(), [monthRead, weekRead]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);

it("explains a failed shared month in Assistant and takes focus to the single Workflows retry", async () => {
  try {
    const month = "2026-02-08..2026-03-09";
    const { relay, reads } = await routedAnalytics({ activityPeriods: { workflows: month, assistant: month } }, true);
    await relay.waitFor(() => section("Workflows").querySelector('[role="alert"]'), "month refusal");
    await relay.waitFor(() => section("Runs history").textContent?.includes("No runs in this period") || undefined, "independent week");
    const assistant = section("Assistant");
    assert.match(assistant.textContent ?? "", /shared with Workflows/);
    const jump = buttonsIn(assistant).find(button => button.textContent === "Go to Retry");
    const retries = buttonsIn(document).filter(button => button.textContent === "Retry");
    assert.equal(retries.length, 1);
    const retry = retries[0];
    assert.ok(jump && retry && section("Workflows").contains(retry));
    await act(async () => {
      jump.focus();
      jump.click();
    });
    assert.ok(document.activeElement === retry);
    await act(async () => retry.click());
    await relay.waitFor(() => assistant.textContent?.includes("No assistant use") || undefined, "recovered usage");
    assert.ok(document.activeElement === section("Workflows results"));
    assert.match(section("Workflows").textContent ?? "", /No finished runs/);
    assert.deepEqual(reads.sort(), [monthRead, monthRead, weekRead]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);

it("retries a distinct Assistant summary without reading either population again", async () => {
  try {
    const { relay, reads, client, mount } = await routedAnalytics(
      { activityPeriods: { workflows: "", assistant: "2026-02-08..2026-03-09" } }, true);
    const assistant = section("Assistant");
    await relay.waitFor(() => assistant.querySelector('[role="alert"]'), "usage refusal");
    await relay.waitFor(() => section("Workflows").textContent?.includes("No finished runs") || undefined, "independent workflows");
    assert.doesNotMatch(assistant.textContent ?? "", /No assistant use/u);
    const retry = buttonsIn(assistant).find(button => button.textContent === "Retry");
    assert.ok(retry);
    await act(async () => retry.click());
    await relay.waitFor(() => assistant.textContent?.includes("No assistant use") || undefined, "usage retry");
    const summary = monthRead.replace("population", "activity");
    assert.deepEqual(reads.sort(), [summary, summary, weekRead]);
    await screen.dispose();
    await act(async () => changeRunData(client, "2026-02-10"));
    assert.deepEqual(reads, [summary, summary, weekRead]);
    await mount();
    await relay.waitFor(() => section("Assistant").textContent?.includes("No assistant use") || undefined, "refreshed usage after reopening");
    assert.deepEqual(reads, [summary, summary, weekRead, summary]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);

it("withholds the shared week on the first commit after runs change while Analytics is closed", async () => {
  const release = Promise.withResolvers<void>();
  try {
    const { relay, reads, client, mount } = await routedAnalytics({}, false, undefined, () => release.promise);
    await relay.waitFor(() => section("Assistant").textContent?.includes("No assistant use") || undefined, "initial week");
    await screen.dispose();
    await act(async () => changeRunData(client, "2026-03-09"));
    const frames: string[] = [];
    let pending = true;
    await mount(() => {
      if (!pending) return;
      frames.push(document.body.textContent ?? "");
      assert.ok(!buttonsIn(document).some(button => button.textContent === "Export" && button.getAttribute("aria-disabled") === null));
    });
    await relay.waitFor(() => reads.length === 2 || undefined, "shared refresh");
    assert.ok(frames.length);
    for (const frame of frames) assert.doesNotMatch(frame, /No runs in this period|No finished runs|No assistant use/u);
    pending = false;
    release.resolve();
    await relay.waitFor(() => section("Assistant").textContent?.includes("No assistant use") || undefined, "fresh week");
    assert.deepEqual(reads, [weekRead, weekRead]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    release.resolve();
    await screen.dispose();
  }
}, 180_000);

it("revalidates a tokenless week on reopen once the guaranteed half-life elapses", async () => {
  const now = performance.now.bind(performance);
  let offset = 0;
  const elapsed = vi.spyOn(performance, "now").mockImplementation(() => now() + offset);
  const release = Promise.withResolvers<void>();
  try {
    const { relay, reads, mount } = await routedAnalytics({}, false, undefined, async () => release.promise);
    const loaded = () => section("Assistant").textContent?.includes("No assistant use") || undefined;
    await relay.waitFor(loaded, "initial week");
    await screen.dispose();
    offset = 6 * 60_000;
    await mount();
    assert.ok(loaded());
    assert.deepEqual(reads, [weekRead]);
    await screen.dispose();
    offset = 8 * 60_000;
    await mount();
    assert.equal(loaded(), undefined);
    assert.ok(!buttonsIn(document).some(button => button.textContent === "Export" && button.getAttribute("aria-disabled") === null));
    await relay.waitFor(() => reads.length === 2 || undefined, "replacement population");
    release.resolve();
    await relay.waitFor(loaded, "revalidated week");
    assert.deepEqual(reads, [weekRead, weekRead]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    elapsed.mockRestore();
    release.resolve();
    await screen.dispose();
  }
}, 180_000);

it("hides a cancelled reset on reopen through refusal until a new read confirms the week", async () => {
  const release = Promise.withResolvers<void>();
  try {
    const { relay, reads, client, mount } = await routedAnalytics({}, false, undefined, async () => {
      await release.promise;
      return reads.length === 3 ? Response.json({}, { status: 503 }) : undefined;
    });
    const loaded = () => section("Assistant").textContent?.includes("No assistant use") || undefined;
    await relay.waitFor(loaded, "initial week");
    await act(async () => dropKeptResults(client));
    await relay.waitFor(() => reads.length === 2 || undefined, "reset read");
    await screen.dispose();
    const frames: string[] = [];
    let confirmed = false;
    await mount(() => {
      if (confirmed) return;
      frames.push(document.body.textContent ?? "");
      assert.ok(!buttonsIn(document).some(button => button.textContent === "Export" && button.getAttribute("aria-disabled") === null));
    });
    await relay.waitFor(() => reads.length === 3 || undefined, "replacement after cancellation");
    release.resolve();
    const retry = await relay.waitFor(() => buttonsIn(section("Runs history")).find(button => button.textContent === "Retry"), "week refusal");
    assert.ok(frames.length);
    for (const frame of frames) assert.doesNotMatch(frame, /No runs in this period|No finished runs|No assistant use/u);
    confirmed = true;
    assert.ok(retry);
    await act(async () => retry.click());
    await relay.waitFor(loaded, "confirmed week");
    assert.deepEqual(reads, [weekRead, weekRead, weekRead, weekRead]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    release.resolve();
    await screen.dispose();
  }
}, 180_000);

it("keeps a previous drilldown hidden until its replacement rows arrive after reopening", async () => {
  const release = Promise.withResolvers<void>();
  const empty = "No matching runs in this period";
  const frames: string[] = [];
  let selections = 0;
  try {
    const { relay, reads, client, mount } = await routedAnalytics({
      activityOrigin: { section: "Runs", period: "2026-03-03..2026-03-09" }, activityBrowse: { metric: "completed", page: 0 },
    }, false, undefined, async pathname => {
      if (!pathname.endsWith("/selected")) return;
      selections++;
      if (selections > 1) await release.promise;
    });
    const rows = () => document.querySelector('[aria-label="Analytics runs"]')?.textContent?.includes(empty) || undefined;
    await relay.waitFor(rows, "the original empty drilldown");
    await screen.dispose();
    await act(async () => changeRunData(client, "2026-03-09"));
    const capture = () => {
      frames.push(document.body.textContent ?? "");
    };
    await mount(capture);
    await relay.waitFor(() => selections === 2 || undefined, "the new population awaiting rows");
    assert.ok(!rows());
    await screen.dispose();
    await mount(capture);
    await relay.waitFor(() => selections === 3 || undefined, "the reopened population awaiting rows");
    assert.ok(frames.length);
    for (const frame of frames) assert.ok(!frame.includes(empty));
    assert.ok(!rows());
    release.resolve();
    await relay.waitFor(rows, "the confirmed replacement rows");
    assert.deepEqual(reads.filter(read => read.startsWith("population ")), [weekRead, weekRead]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    release.resolve();
    await screen.dispose();
  }
}, 180_000);
