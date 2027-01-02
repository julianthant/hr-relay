// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { ActivityPopulationSelectedRequestSchema, type ActivityPopulationSelection } from "../../../src/models/dashboard/activity.js";
import { FrontendBootstrapWireSchema } from "../../../src/models/dashboard/bootstrap.js";
import type { DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { DashboardCommandRequestSchema } from "../../../src/rules/commands/commands.js";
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

function observedClient(origin: string, read: (url: URL, forward: () => Promise<Response>, init?: RequestInit) => Promise<Response>) {
  return createDashboardClient({ baseUrl: origin, fetchImpl: (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    return read(new URL(url), () => fetch(url, { ...init, headers }), init);
  } });
}

function openAnalytics(search: string) {
  return act(async () => {
    const current: unknown = window.history.state;
    assert.ok(current && typeof current === "object");
    const cursor: unknown = Reflect.get(current, "hrDashboardRouteCursor");
    assert.ok(typeof cursor === "number");
    const next = { ...current, hrDashboardRouteCursor: cursor + 1 };
    window.history.pushState(next, "", `/${search}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: next }));
  });
}

async function readFixtureClock(client: DashboardClient) {
  assert.equal((await client.readProfileSession()).state, "active");
  return (await client.bootstrap()).serverClock;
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
  const serverClock = await readFixtureClock(relay.client);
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
  assert.ok(dateMenu() === null);
  assert.ok(document.querySelector('[role="menu"][aria-label="Queue options"]') === null);
  assert.ok(queueOptions() === null);
  assert.equal(new URLSearchParams(window.location.search).has("day"), false);
  for (const key of ["j", "k", "n", "r"]) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => { window.dispatchEvent(event); });
    assert.equal(event.defaultPrevented, false);
  }
  failWake.resolve();
  const button = await relay.waitFor(retry, "Retry for the refused date");
  assert.equal(columns.getAttribute("aria-hidden"), "true");
  assert.ok(queueOptions() === null);
  assert.ok(dateMenu() === null);
  assert.equal(recoveredReads, 1);
  assert.equal(readDays.includes(`dashboard-day:${today}`), false);
  await show("hidden");
  await act(async () => button.click());
  assert.equal(recoveredReads, 1);
  assert.ok(retry() === button);

  await show("visible");
  const repeated = await relay.waitFor(retry, "Retry after another refused wake");
  assert.equal(recoveredReads, 2);
  await act(async () => repeated.click());
  await relay.waitFor(() => columns.getAttribute("aria-hidden") === null && readDays.includes(`dashboard-day:${today}`) || undefined, "Queue on the confirmed day");
  assert.equal(recoveredReads, 3);
  assert.ok(document.querySelector(".dashboard-panel-columns") === columns);
  assert.ok(queueOptions());
  assert.ok(dateMenu() === null);
  assert.equal(new URLSearchParams(window.location.search).has("day"), false);
  assert.ok(retry() === undefined);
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

it("offers the Logs shortcut only while the selected Today run can receive focus", async () => {
  const relay = await world.open();
  await readFixtureClock(relay.client);
  const [run] = await relay.startBatch("person-lookup", [
    { mode: "search", crmCheck: false, keepNonHdh: false, includeCrmDates: false, emplId: "10800001" },
  ]);
  assert.ok(run);
  await relay.ends(run, "done");
  const show = visibility();
  const wake = Promise.withResolvers<void>();
  let slept = false, waiting = false;
  const client = observedClient(relay.origin, async ({ pathname }, forward) => {
    if (slept && pathname === "/api/v1/bootstrap") {
      waiting = true;
      await wake.promise;
    }
    return forward();
  });
  window.history.replaceState(null, "", `/?run=${run}&section=logs`);
  const skip = () => [...document.querySelectorAll("a")].find(link => link.textContent === "Skip to run logs");
  await screen.mountSurface(client, createElement(DashboardApp));
  await relay.waitFor(skip, "the selected run shortcut");
  await show("hidden");
  slept = true;
  const wall = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => wall() + 86_400_000);
  try {
    await show("visible");
    await relay.waitFor(() => waiting || undefined, "the held date check");
    assert.ok(skip() === undefined);
    assert.ok(document.querySelector(".dashboard-panel-columns[inert]") !== null);
  } finally { wake.resolve(); }
  const link = await relay.waitFor(skip, "the restored Logs shortcut");
  await act(async () => link.click());
  assert.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
  assert.deepEqual(relay.stored.runs().map(row => row.runId), [run]);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

it("opens default Analytics while the confirmed Today stream reconnects before its first frame", async () => {
  const relay = await world.open(undefined, "2026-12-22T18:30:00.000Z");
  const clock = await readFixtureClock(relay.client);
  const today = serverLocalDay(clock);
  const prior = serverLocalDay({ ...clock, now: new Date(Date.parse(clock.now) - 86_400_000).toISOString() });
  const ends: (string | null)[] = [];
  let reconnecting = false;
  const observed = observedClient(relay.origin, async ({ pathname, searchParams }, forward) => {
    if (pathname === activityPath) ends.push(searchParams.get("to"));
    return forward();
  });
  const client: DashboardClient = { ...observed, subscribeDay(input) {
    if (input.day !== today) return observed.subscribeDay(input);
    return observed.subscribeDay({ ...input, onDay() {
      reconnecting = true;
      input.onState({ state: "reconnecting" });
    }, onState(state) {
      if (!reconnecting) input.onState(state);
    } });
  } };
  window.history.replaceState(null, "", `/?day=${prior}`);
  await screen.mountSurface(client, createElement(DashboardApp));
  await relay.waitFor(queueOptions, "the prior day's Queue");
  await openAnalytics("?settings=activity");
  await loadLazyPages();
  await relay.waitFor(() => reconnecting && document.body.textContent?.includes("No runs in this period") || undefined, "Analytics during Queue recovery");
  assert.deepEqual(ends, [today]);
  assert.deepEqual(relay.stored.runs(), []);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

function settledBatch(frame: DashboardDayWire, runs: readonly string[]) {
  const count = frame.monthCounts.find(row => row.day === frame.day)?.count;
  if (count !== runs.length || !runs.every(run => frame.queueSurfaces.some(row => row.runId === run && row.status === "done"))) return false;
  if (frame.workerAuthority.state !== "present" || frame.unavailableWorkerCards?.some(card => card.member.workflowId === "person-lookup")) return false;
  const members = frame.workerAuthority.members.filter(member => member.workflow === "person-lookup" && member.retiredAt === null);
  const workers = frame.workerCards.filter(card => card.workflowId === "person-lookup");
  return members.length > 0
    && members.every(member => workers.some(card => !card.sample && card.workerId === member.workerId))
    && workers.every(card => card.state === "idle" && card.currentRun.state === "absent")
    && workers.some(card => !card.sample && card.lastRun?.state === "present" && card.lastRun.outcome === "done" && runs.includes(card.lastRun.runId));
}

it("coalesces terminal day updates into one visible Analytics population and browse refresh", async () => {
  const relay = await world.open();
  const serverClock = await readFixtureClock(relay.client);
  const day = serverLocalDay(serverClock);
  const show = visibility();
  const population: { from: string | null; to: string | null; shown: DocumentVisibilityState }[] = [];
  const browse: DocumentVisibilityState[] = [];
  const dispatches: { live: boolean; cursor: string | undefined; signal: AbortSignal | null | undefined }[] = [];
  let current: { frame: DashboardDayWire; cursor: string | undefined; ready: boolean } | undefined;
  let live = false;
  const observed = observedClient(relay.origin, ({ pathname, searchParams }, forward, init) => {
    if (pathname === activityPath) {
      population.push({ from: searchParams.get("from"), to: searchParams.get("to"), shown: document.visibilityState });
      dispatches.push({ live, cursor: current?.cursor, signal: init?.signal });
    }
    if (pathname === `${activityPath}/selected`) browse.push(document.visibilityState);
    return forward();
  });
  const client: DashboardClient = {
    ...observed,
    subscribeDay: input => observed.subscribeDay({ ...input, onState(state) {
      input.onState(state);
      if (input.day !== day) return;
      live = state.state === "live";
      if (state.state === "connecting") current = undefined;
    }, onDay(frame, cursor, counts) {
      if (frame.day === day) current = { frame, cursor, ready: counts === "ready" };
      input.onDay(frame, cursor, counts);
    } }),
  };
  const selection = encodeURIComponent(JSON.stringify({ activityBrowse: { metric: "completed", page: 0 } }));
  await screen.mountSurface(client, createElement(DashboardApp));
  await relay.waitFor(() => live && current?.ready || undefined, "the live opening day with month counts");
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
  await relay.waitFor(() => live && current?.ready && settledBatch(current.frame, runs) || undefined,
    "both terminal rows, the matching day count and all Person Lookup workers idle in one live frame");
  assert.deepEqual(population, [{ from: day, to: day, shown: "visible" }]);
  assert.deepEqual(browse, ["visible"]);

  await show("visible");
  await relay.waitFor(() => browse.length === 2 && results.getAttribute("aria-busy") === null || undefined, "refreshed Analytics browse");
  assert.deepEqual(population, [{ from: day, to: day, shown: "visible" }, { from: day, to: day, shown: "visible" }],
    JSON.stringify(dispatches.map(({ live, cursor, signal }) => ({ live, cursor, aborted: signal?.aborted }))));
  assert.deepEqual(browse, ["visible", "visible"]);
  assert.ok(results.querySelector('[role="alert"]') === null);
  assert.equal(results.querySelector('[role="status"]')?.textContent, "2 runs");
  assert.deepEqual(relay.stored.runs().map(run => run.runId), runs);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

type Reply<Value> = { value: Value } | { error: unknown };
type ReadTrace<Value> = { reply?: Reply<Value> };

function traceRead<Value>(pending: Promise<Value>, reads: ReadTrace<Value>[]) {
  const read: ReadTrace<Value> = {};
  reads.push(read);
  return pending.then(value => {
    read.reply = { value };
    return value;
  }, (error: unknown) => {
    read.reply = { error };
    throw error;
  });
}

function requireReply<Value>(reply: Reply<Value>, stage: string): Value {
  if ("error" in reply) throw new Error(stage, { cause: reply.error });
  return reply.value;
}

type JourneyStore = Awaited<ReturnType<typeof world.open>>["stored"];
type Position = ReturnType<JourneyStore["authorityPosition"]>;
type Snapshot = ActivityPopulationSelection["snapshot"];

function selectedRequest(init: RequestInit | undefined) {
  assert.ok(init?.method === "POST" && typeof init.body === "string");
  const parsed = ActivityPopulationSelectedRequestSchema.safeParse(JSON.parse(init.body));
  assert.ok(parsed.success, "the selected Analytics request has the served wire shape");
  return parsed.data;
}

type WireRead = { request: ReturnType<typeof selectedRequest>; beforeDispatch: Position; afterRefusal?: Position };

function positionEvidence(position: Position | undefined, refreshed: Snapshot, submitted: Snapshot) {
  if (position === undefined) return undefined;
  return { generation: position.generation, cursor: position.cursor, matchesRefreshedSource: position.source === refreshed.sourceIdentity,
    matchesClientSource: position.source === submitted.sourceIdentity };
}

function selectionEvidence(refreshed: Snapshot, submitted: Snapshot, wire: WireRead | undefined) {
  const address = ({ from, to, authorityGeneration }: Snapshot) => ({ from, to, authorityGeneration });
  return {
    refreshed: address(refreshed), suppliedToClient: address(submitted),
    clientSelectionMatchesRefreshed: submitted.token === refreshed.token,
    clientSourceMatchesRefreshed: submitted.sourceIdentity === refreshed.sourceIdentity,
    wire: wire === undefined ? undefined : {
      from: wire.request.from, to: wire.request.to,
      matchesRefreshedToken: wire.request.snapshot === refreshed.token,
      matchesClientToken: wire.request.snapshot === submitted.token,
      matchesClientBounds: wire.request.from === submitted.from && wire.request.to === submitted.to,
    },
    beforeDispatch: positionEvidence(wire?.beforeDispatch, refreshed, submitted),
    afterRefusalResponse: positionEvidence(wire?.afterRefusal, refreshed, submitted),
  };
}

function changedTables(store: JourneyStore, from: Position | undefined, to: Position | undefined) {
  if (from === undefined || to === undefined) return undefined;
  const tables = store.authorityTables(from.cursor, to.cursor);
  const retainedEntries = tables.reduce((total, item) => total + item.entries, 0);
  return { after: from.cursor, through: to.cursor, complete: retainedEntries === to.cursor - from.cursor, tables };
}

function assertSelectedReply({ selected, refreshed, clientSelection, wireReads, store, beforeWake, first }: {
  selected: Reply<Awaited<ReturnType<DashboardClient["readActivityPopulation"]>>>;
  refreshed: Snapshot;
  clientSelection: Snapshot;
  wireReads: readonly WireRead[];
  store: JourneyStore;
  beforeWake: Position | undefined;
  first: string;
}) {
  const wire = wireReads[0];
  const evidence = selectionEvidence(refreshed, clientSelection, wire);
  if ("error" in selected) {
    const change = {
      beforeWake: positionEvidence(beforeWake, refreshed, clientSelection),
      wakeThroughDispatch: changedTables(store, beforeWake, wire?.beforeDispatch),
      dispatchThroughRefusal: changedTables(store, wire?.beforeDispatch, wire?.afterRefusal),
    };
    throw new Error(`Explicit Analytics selected read refused: ${JSON.stringify({ ...evidence, change })}`, { cause: selected.error });
  }
  assert.equal(wireReads.length, 1);
  assert.ok(evidence.clientSelectionMatchesRefreshed && evidence.clientSourceMatchesRefreshed);
  assert.ok(evidence.wire?.matchesRefreshedToken && evidence.wire.matchesClientToken && evidence.wire.matchesClientBounds);
  assert.ok(selected.value.selection.snapshot.token === refreshed.token, "the selected reply matches the refreshed population");
  assert.equal(selected.value.browse?.identity.browse.query, first);
  assert.equal(selected.value.browse?.total, 2);
  assert.equal(selected.value.browse?.totalMatches, 1);
  assert.deepEqual(selected.value.browse?.rows.map(row => row.runId), [first]);
}

it.each(["default", "explicit"] as const)("keeps the active Analytics search when the date check holds the %s range", async range => {
  const relay = await world.open(undefined, "2026-12-22T18:30:00.000Z");
  const serverClock = await readFixtureClock(relay.client);
  const day = serverLocalDay(serverClock);
  const show = visibility();
  const pendingDate = Promise.withResolvers<"refuse" | "continue">();
  const resumeIdleRefresh = Promise.withResolvers<void>();
  const idleCommands: ReturnType<DashboardClient["executeCommand"]>[] = [];
  const population: (string | null)[] = [], queries: (string | undefined)[] = [];
  const populationReads: ReadTrace<Awaited<ReturnType<DashboardClient["activityPopulation"]>>>[] = [];
  const selectedReads: ReadTrace<Awaited<ReturnType<DashboardClient["readActivityPopulation"]>>>[] = [];
  const submitted: Snapshot[] = [], wireReads: WireRead[] = [];
  const terminal = new Set<string>();
  let settledWorkers = new Set<string>();
  let dayLive = false, sleep = false, dateReads = 0;
  let heldDateSignal: AbortSignal | null | undefined;
  const observed = observedClient(relay.origin, async ({ pathname, searchParams }, forward, init) => {
    if (pathname === activityPath) population.push(searchParams.get("to"));
    if (range === "explicit" && sleep && pathname === `${activityPath}/selected`) {
      const wire: WireRead = { request: selectedRequest(init), beforeDispatch: relay.stored.authorityPosition() };
      wireReads.push(wire);
      const response = await forward();
      if (response.status === 409) wire.afterRefusal = relay.stored.authorityPosition();
      return response;
    }
    if (pathname !== "/api/v1/bootstrap" || !sleep || ++dateReads !== 1) return forward();
    heldDateSignal = init?.signal;
    if (await pendingDate.promise === "continue") return forward();
    return Response.json({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Synthetic clock refusal", retryable: true }, { status: 503 });
  });
  const client: DashboardClient = {
    ...observed,
    executeCommand(raw) {
      const command = DashboardCommandRequestSchema.parse(raw);
      if (!sleep || command.family !== "worker-browser" || command.type !== "refresh-browser") return observed.executeCommand(raw);
      const result = resumeIdleRefresh.promise.then(() => observed.executeCommand(raw));
      idleCommands.push(result);
      return result;
    },
    activityPopulation(from, to, signal) {
      return traceRead(observed.activityPopulation(from, to, signal), populationReads);
    },
    readActivityPopulation(selection, browse, signal) {
      queries.push(browse?.query);
      submitted.push(selection.snapshot);
      return traceRead(observed.readActivityPopulation(selection, browse, signal), selectedReads);
    },
    subscribeDay(input) {
      return observed.subscribeDay({ ...input, onState(state) {
        input.onState(state);
        dayLive = state.state === "live";
      }, onDay(frame, cursor, counts) {
        input.onDay(frame, cursor, counts);
        for (const row of frame.queueSurfaces) if (row.status === "done") terminal.add(row.runId);
        settledWorkers = new Set(frame.workerCards.flatMap(card => card.state === "idle" && card.currentRun.state === "absent"
          && card.lastRun?.state === "present" && card.lastRun.outcome === "done" ? [card.lastRun.runId] : []));
      } });
    },
  };
  const start = async (emplId: string) => {
    const [runId] = await relay.startBatch("person-lookup", [
      { mode: "search", crmCheck: false, keepNonHdh: false, includeCrmDates: false, emplId },
    ]);
    assert.ok(runId);
    await relay.ends(runId, "done");
    return runId;
  };
  const first = await start("10800001");
  await screen.mountSurface(client, createElement(DashboardApp));
  await relay.waitFor(() => dayLive && terminal.has(first) && settledWorkers.has(first) || undefined, "the live day and the first worker back at idle");
  const selection = encodeURIComponent(JSON.stringify({ activityBrowse: { metric: "completed", page: 0 } }));
  const date = range === "default" ? "" : `&activity=${day}..${day}`;
  await openAnalytics(`?settings=activity${date}&view=${selection}`);
  await loadLazyPages();
  const region = () => document.querySelector<HTMLElement>('[aria-label="Analytics results"]');
  const search = () => region()?.querySelector<HTMLInputElement>('input[aria-label="Search runs"]');
  await relay.type(() => region() ?? null, "Search runs", first);
  await relay.waitFor(() => queries.at(-1) === first && region()?.getAttribute("aria-busy") === null || undefined, "the filtered browse");
  assert.ok(region()?.textContent?.includes("1 of 1"));
  assert.equal(decodeURIComponent(window.location.search).includes(first), false);
  const populationBefore = population.length, browsesBefore = queries.length;
  const populationReadsBefore = populationReads.length;

  await show("hidden");
  const second = await start("10800002");
  await relay.waitFor(() => dayLive && terminal.has(second) && settledWorkers.has(second) || undefined, "the terminal frame and the second worker back at idle");
  assert.equal(population.length, populationBefore);
  assert.equal(queries.length, browsesBefore);
  sleep = true;
  const wall = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => wall() + 86_400_000);
  const beforeWake = range === "explicit" ? relay.stored.authorityPosition() : undefined;
  try {
    await show("visible");
    await relay.waitFor(() => dateReads === 1 || undefined, "the held date read");

    if (range === "default") {
      assert.ok(search() === undefined);
      assert.equal(population.length, populationBefore);
      assert.equal(queries.length, browsesBefore);
      pendingDate.resolve("refuse");
      const action = await relay.waitFor(retry, "visible Retry for the refused date");
      assert.equal(queries.length, browsesBefore);
      await act(async () => action.click());
      assert.equal(dateReads, 2);
    } else {
      assert.equal(search()?.value, first);
      assert.ok(retry() === undefined);
      let stage = "population dispatch";
      await relay.waitFor(() => {
        const populationRead = populationReads[populationReadsBefore];
        if (populationRead === undefined) return undefined;
        stage = "population reply";
        if (populationRead.reply === undefined) return undefined;
        const refreshed = requireReply(populationRead.reply, "The explicit Analytics population read was refused");
        assert.deepEqual(new Set(refreshed.population.filter(run => run.status === "done").map(run => run.runId)), new Set([first, second]));
        stage = "selected dispatch";
        const selectedRead = selectedReads[browsesBefore];
        if (selectedRead === undefined) return undefined;
        stage = "selected reply";
        const selected = selectedRead.reply;
        if (selected === undefined) return undefined;
        assertSelectedReply({
          selected, refreshed: refreshed.snapshot, clientSelection: submitted[browsesBefore],
          wireReads, store: relay.stored, beforeWake, first,
        });
        stage = "rendering";
        return search()?.value === first && region()?.getAttribute("aria-busy") === null && region()?.textContent?.includes("1 of 2") || undefined;
      }, "the explicit range to finish while the date is held").catch((error: unknown) => {
        throw new Error(`Explicit Analytics stopped at ${stage}`, { cause: error });
      });
      assert.ok(heldDateSignal && !heldDateSignal.aborted, "the first date read still owns the held response");
      assert.equal(dateReads, 1);
    }
    pendingDate.resolve("continue");
    await relay.waitFor(() => search()?.value === first && queries.length > browsesBefore
      && region()?.getAttribute("aria-busy") === null || undefined, "the retained Analytics search");
    assert.deepEqual(queries.slice(browsesBefore), [first]);
    assert.deepEqual(population.slice(populationBefore), [day]);
    assert.match(region()?.textContent ?? "", /1 of 2/u);
    assert.equal(decodeURIComponent(window.location.search).includes(first), false);
  } finally {
    pendingDate.resolve("continue");
    resumeIdleRefresh.resolve();
    await Promise.all(idleCommands);
  }
  assert.deepEqual(new Set(relay.stored.runs().map(run => run.runId)), new Set([first, second]));
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);
