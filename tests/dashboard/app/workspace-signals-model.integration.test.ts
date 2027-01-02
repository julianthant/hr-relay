// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { BOUNDED_READ_BUDGET_MS } from "../../../src/dashboard/client/read-deadline.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { newEditableWorkbook } from "../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js";
import { SEARCH_PAUSE_MS } from "../../../src/dashboard/state/search-wiring-adapter.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { buttonsIn, createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await screen.dispose();
  await world.cleanup();
}, 60_000);

it("opens one profile and preflight read in Strict Mode and sends a hidden search only once on return", async () => {
  const relay = await world.open();
  const paths: string[] = [];
  const count = (path: string) => paths.filter(value => value === path).length;
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: (url, init) => {
    paths.push(new URL(url).pathname);
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    return fetch(url, { ...init, headers });
  } });
  const children = createElement(DashboardApp);
  await screen.mount(createElement(StrictMode, null, createElement(DashboardClientProvider, { client, children })));
  const search = await relay.waitFor(() => document.querySelector<HTMLButtonElement>('button[aria-label="Search"]'), "Search");
  assert.equal(count("/api/v1/profile/state"), 1);
  assert.equal(count("/api/v1/preflight"), 1);
  assert.equal(count("/api/v1/assistant/model-preference"), 1);
  assert.equal(count("/api/v1/application-lifecycle"), 1);
  assert.equal(count("/api/v1/search"), 0);

  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => search.click());
  visibility.mockReturnValue("hidden");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(SEARCH_PAUSE_MS);
  });
  assert.equal(count("/api/v1/search"), 0);
  vi.useRealTimers();
  visibility.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await relay.waitFor(() => document.querySelector('input[aria-label="Search Relay"]'), "open search");
  await relay.waitFor(() => !document.querySelector('[aria-label="Loading runs"]') || undefined, "search results");
  assert.equal(count("/api/v1/search"), 1);
  assert.equal(count("/api/v1/application-lifecycle"), 2);
  assert.equal(document.body.textContent?.includes("Could not load runs"), false);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

it("holds a settled search at its first page while hidden and asks for the rest once on return", async () => {
  const relay = await world.open();
  const people = Array.from({ length: 21 }, (_, index) => ({
    mode: "search", crmCheck: false, keepNonHdh: false, includeCrmDates: false, emplId: String(10_800_001 + index),
  }));
  for (const runId of await relay.startBatch("person-lookup", people)) await relay.ends(runId, "done");
  const settled = relay.stored.runs();
  assert.equal(settled.length, 21);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const change = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const searches: { page: "first" | "next"; shown: DocumentVisibilityState }[] = [];
  let answered = false;
  const release = Promise.withResolvers<void>();
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    if (pathname !== "/api/v1/search") return fetch(url, { ...init, headers });
    searches.push({ page: searchParams.has("cursor") ? "next" : "first", shown: document.visibilityState });
    const response = await fetch(url, { ...init, headers });
    answered = true;
    await release.promise;
    return response;
  } });
  const rows = () => document.querySelectorAll('.search-palette-list [data-value^="run:"]').length;
  const filter = () => document.querySelector('[role="group"][aria-label="Filter results"]');
  await screen.mountSurface(client, createElement(DashboardApp));
  const search = await relay.waitFor(() => document.querySelector<HTMLButtonElement>('button[aria-label="Search"]'), "Search");
  await act(async () => search.click());
  await relay.waitFor(() => answered || undefined, "the first page to be answered");
  await relay.press(filter, /^Runs$/u);
  assert.equal(rows(), 0);

  await change("hidden");
  release.resolve();
  await relay.waitFor(() => rows() === 20 || undefined, "the first page on the hidden screen");
  await change("hidden");
  assert.deepEqual(searches, [{ page: "first", shown: "visible" }]);

  await change("visible");
  await relay.waitFor(() => rows() === 21 || undefined, "every run after the return");
  await change("hidden");
  await change("visible");
  assert.deepEqual(searches, [{ page: "first", shown: "visible" }, { page: "next", shown: "visible" }]);
  assert.deepEqual(relay.stored.runs(), settled);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

it("cancels a status read that a return to the window replaces or closing the dashboard leaves behind", async () => {
  const relay = await world.open();
  const reads: { signal: AbortSignal | null | undefined; answered: boolean; consumed: boolean; release: () => void }[] = [];
  const posts: { path: string; body: unknown }[] = [];
  let hold = false;
  const client = createDashboardClient({ baseUrl: relay.origin, surface: () => "queue", fetchImpl: async (url, init) => {
    const { pathname, search } = new URL(url);
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    if (init?.method === "POST") posts.push({ path: pathname, body: init.body });
    if (pathname !== "/api/v1/application-lifecycle" || search !== "") return fetch(url, { ...init, headers });
    const gate = Promise.withResolvers<void>();
    const read = { signal: init?.signal, answered: false, consumed: false, release: gate.resolve };
    reads.push(read);
    if (!hold) read.release();
    const reply = await fetch(url, { ...init, headers });
    const json = reply.json.bind(reply);
    reply.json = async () => {
      try {
        await gate.promise;
        read.signal?.throwIfAborted();
        const body: unknown = await json();
        return body;
      } finally { read.consumed = true; }
    };
    read.answered = true;
    return reply;
  } });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const change = (state: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const hide = async () => {
    const before = reads.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await change("hidden");
    await act(async () => { vi.advanceTimersByTime(5_000); });
    vi.useRealTimers();
    assert.equal(reads.length, before);
  };
  const reveal = async () => {
    const index = reads.length;
    await change("visible");
    const read = await relay.waitFor(() => reads[index]?.answered ? reads[index] : undefined, "the status answer on return");
    assert.equal(reads.length, index + 1);
    return read;
  };
  const consumed = async (read: (typeof reads)[number]) => {
    await act(async () => read.release());
    await relay.waitFor(() => read.consumed || undefined, "the status answer to be read");
    await act(async () => undefined);
  };
  const shows = (text: string) => document.body.textContent?.includes(text);
  try {
    await screen.mountSurface(client, createElement(DashboardApp));
    await relay.waitFor(() => document.querySelector('button[aria-label="Search"]'), "Search");
    await consumed(await relay.waitFor(() => reads[0], "the first status read"));
    assert.equal(reads.length, 1);

    await hide();
    hold = true;
    const replaced = await reveal();
    assert.ok(replaced.signal, "the status read carries a cancellation signal");
    assert.equal(replaced.signal.aborted, false);
    await hide();
    assert.equal(replaced.signal.aborted, false);
    hold = false;
    const current = await reveal();
    assert.equal(replaced.signal.aborted, true);
    assert.equal(current.signal?.aborted, false);
    await consumed(current);
    await consumed(replaced);
    assert.equal(shows("Relay quits after runs pause"), false);
    assert.equal(shows("Reopen the app to pause or quit Relay"), false);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
    await relay.waitFor(() => buttonsIn(document).find(button => button.textContent === "Quit" && !button.disabled), "Quit to be ready");
    await relay.press(() => document.querySelector('[role="dialog"]'), /^Keep working$/u);
    assert.equal(reads.length, 3);

    await hide();
    hold = true;
    const abandoned = await reveal();
    assert.equal(abandoned.signal?.aborted, false);
    await screen.dispose();
    assert.equal(abandoned.signal?.aborted, true);
    await consumed(abandoned);
    await change("hidden");
    await change("visible");
    assert.equal(reads.length, 4);
    assert.deepEqual(posts.filter(({ path }) => path.startsWith("/api/v1/commands")), []);
    assert.deepEqual(posts.filter(({ path, body }) => path === "/api/v1/debug/errors" && typeof body === "string" && /lifecycle/iu.test(body)), []);
    assert.deepEqual(relay.stored.runs(), []);
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    hold = false;
    for (const read of reads) read.release();
  }
}, 180_000);

it("cancels the startup attention check when the dashboard closes before its answer and reads again when reopened", async () => {
  const relay = await world.open();
  const checks: (AbortSignal | null | undefined)[] = [];
  const posts: { path: string; body: unknown }[] = [];
  const release = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<void>();
  const client = createDashboardClient({ baseUrl: relay.origin, surface: () => "queue", fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    const { pathname, search } = new URL(url);
    if (init?.method === "POST") posts.push({ path: pathname, body: init.body });
    if (pathname !== "/api/v1/preflight" || search !== "" || checks.push(init?.signal) > 1) return fetch(url, { ...init, headers });
    await release.promise;
    const busy = Response.json({ state: "error", code: "PREFLIGHT_READ_UNAVAILABLE", message: "Synthetic busy check", retryable: true }, { status: 503 });
    const json = busy.json.bind(busy);
    busy.json = () => json().finally(() => decoded.resolve());
    return busy;
  } });
  const children = createElement(DashboardApp);
  const openDashboard = () => screen.mount(createElement(StrictMode, null, createElement(DashboardClientProvider, { client, children })));
  try {
    await openDashboard();
    const pending = await relay.waitFor(() => checks[0], "the startup attention check");
    assert.equal(checks.length, 1);
    assert.equal(pending.aborted, false);
    await screen.dispose();
    assert.equal(pending.aborted, true, "closing the dashboard cancels its pending attention check");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      release.resolve();
      await decoded.promise;
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(BOUNDED_READ_BUDGET_MS); });
    vi.useRealTimers();
    assert.equal(checks.length, 1);
    assert.deepEqual(posts.filter(({ path, body }) => path === "/api/v1/debug/errors" && typeof body === "string" && /preflight/iu.test(body)), []);

    await openDashboard();
    await relay.waitFor(() => document.querySelector('button[aria-label="Search"]'), "Search after reopening");
    const reopened = await relay.waitFor(() => checks[1], "the reopened attention check");
    assert.equal(reopened.aborted, false);
    assert.equal(checks.length, 2);
    assert.deepEqual(posts.filter(({ path }) => path === "/api/v1/preflight/rerun" || path.startsWith("/api/v1/commands")), []);
    assert.deepEqual(relay.stored.runs(), []);
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally { release.resolve(); }
}, 180_000);

it("keeps a renamed spreadsheet out of Search until its failed catalog read recovers", async () => {
  const relay = await world.open();
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const original = await relay.client.workbookCreate({ ...newEditableWorkbook(), name: "Garden list.xlsx" });
  const retry = Promise.withResolvers<void>();
  let catalogs = 0, compatibility = 0;
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    const { pathname } = new URL(url);
    const reply = await fetch(url, { ...init, headers });
    if (pathname === "/api/v1/workbooks/compatibility" && ++compatibility === 1) return Response.json({ state: "error" }, { status: 500 });
    if (pathname === "/api/v1/workbooks/catalog") {
      catalogs++;
      if (catalogs === 2) return Response.json({ state: "error" }, { status: 500 });
      if (catalogs === 3) await retry.promise;
    }
    return reply;
  } });
  const sheets = () => [...document.querySelectorAll('.search-palette-row[data-value^="sheet:"] .search-palette-row-label')].map(row => row.textContent);
  const unavailable = () => document.body.textContent?.includes("Could not load spreadsheets") || undefined;
  await screen.mountSurface(client, createElement(DashboardApp));
  await relay.press(() => document, /^Search$/u);
  await relay.waitFor(() => sheets().includes(original.workbook.name) || undefined, "the original spreadsheet");
  const library = await relay.waitFor(() => document.querySelector<HTMLElement>('[data-value="action:spreadsheets"]'), "the Spreadsheets action");
  await act(async () => library.click());
  await relay.waitFor(unavailable, "the compatibility failure");
  const renamed = await relay.client.workbookSave(original.libraryId, original.version, { ...original.workbook, name: "Spring list.xlsx" });
  await relay.press(() => document, /^Retry$/u);
  await relay.waitFor(() => catalogs === 2 && compatibility === 2 ? unavailable() : undefined, "the catalog failure");
  await relay.press(() => document, /^Back to app, Close settings$/u);
  try {
    await relay.press(() => document, /^Search$/u);
    await relay.waitFor(() => catalogs === 3 || undefined, "the reopened catalog request");
    assert.deepEqual(sheets(), []);
    assert.ok(unavailable());
  } finally { retry.resolve(); }
  await relay.waitFor(() => sheets().includes(renamed.workbook.name) || undefined, "the recovered spreadsheet");
  assert.equal(sheets().includes(original.workbook.name), false);
  assert.equal(catalogs, 3);
  assert.equal((await relay.client.workbookOpen(original.libraryId)).version, renamed.version);
  assert.deepEqual(relay.stored.writeAttempts(), []);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);
