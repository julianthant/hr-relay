// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { SEARCH_PAUSE_MS } from "../../../src/dashboard/state/search-wiring-adapter.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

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
