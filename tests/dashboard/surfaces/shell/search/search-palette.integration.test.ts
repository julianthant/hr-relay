// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { prepareSearchPages, searchPageRunIds, SEARCH_PAGE_SIZE } from "../../../../support/fixtures/dashboard/search-pages-journey.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const ALL_PREVIEW_SIZE = 5;

function dropNextPageResponse() {
  const send = globalThis.fetch;
  const reads: URLSearchParams[] = [];
  const writes: string[] = [];
  const dropped = Promise.withResolvers<number>();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method !== "GET" && method !== "HEAD") writes.push(url.pathname);
    if (url.pathname !== "/api/v1/search") return send(input, init);
    const drop = url.searchParams.has("cursor") && reads.every(read => !read.has("cursor"));
    reads.push(url.searchParams);
    if (!drop) return send(input, init);
    try {
      const response = await send(input, init);
      await response.arrayBuffer();
      dropped.resolve(response.status);
    } catch (error) {
      dropped.reject(error);
      throw error;
    }
    throw new TypeError("Synthetic Search connection lost");
  });
  return { reads, writes, dropped: dropped.promise };
}

const panel = () => document.querySelector('[role="dialog"]');
const runRows = () => [...panel()?.querySelectorAll('[role="option"][data-value^="run:"]') ?? []];
const runKeys = () => runRows().map(row => row.getAttribute("data-value"));
const retry = () => panel()?.querySelector<HTMLButtonElement>('button[aria-label="Retry"]:enabled');
const failure = () => [...panel()?.querySelectorAll('[role="status"]') ?? []]
  .find(status => status.textContent?.startsWith("Could not load more runs"));

async function selectFilter(name: string) {
  const dialog = panel();
  assert.ok(dialog);
  const button = buttonsIn(dialog).find(candidate => candidate.textContent === name);
  assert.ok(button && !button.disabled, `the ${name} filter is available`);
  await act(async () => button.click());
  assert.equal(button.getAttribute("aria-pressed"), "true");
}

it("keeps the served search rows after a dropped next page and recovers once with Retry", async () => {
  using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const relay = await world.open(undefined, undefined, prepareSearchPages);
  const stored = relay.stored.runs();
  const ids = searchPageRunIds;
  const keys = ids.map(id => `run:${id}`);
  assert.deepEqual(stored, ids.map(runId => ({ runId, state: "terminal", outcome: "cancelled" })));
  const traffic = dropNextPageResponse();
  await relay.show();
  const search = await relay.waitFor(() => document.querySelector("[data-startup-loading]") === null
    ? document.querySelector<HTMLButtonElement>('button[aria-label="Search"]:enabled') : null, "the Search button");
  assert.equal(traffic.reads.length, 0);
  await act(async () => search.click());
  await relay.waitFor(() => runRows()[0] ?? null, "the first served Search page");
  assert.deepEqual(runKeys(), keys.slice(0, ALL_PREVIEW_SIZE));
  const field = panel()?.querySelector('[role="combobox"]');
  assert.ok(field && field === document.activeElement);
  const list = panel()?.querySelector<HTMLElement>('[role="listbox"]');
  assert.ok(list);
  Object.defineProperties(list, { scrollHeight: { value: 1_000 }, clientHeight: { value: 200 } });
  list.scrollTop = 800;
  const scroll = () => { list.dispatchEvent(new Event("scroll")); };
  const writesBeforePaging = [...traffic.writes];
  await act(async () => {
    scroll();
    assert.equal(await traffic.dropped, 200);
  });
  assert.deepEqual(runKeys(), keys.slice(0, ALL_PREVIEW_SIZE));
  await relay.waitFor(() => failure() && retry(), "All shows the paging failure and a Retry button");
  await selectFilter("Runs");
  assert.deepEqual(runKeys(), keys.slice(0, SEARCH_PAGE_SIZE));
  assert.ok(failure() && retry(), "Runs shows the paging failure and a Retry button");
  await act(async () => scroll());
  for (const name of ["Actions", "Workflows", "Spreadsheets"]) {
    await selectFilter(name);
    assert.ok(!failure() && !retry(), `${name} hides the run paging failure`);
  }
  await selectFilter("Runs");
  assert.equal(traffic.reads.length, 2, "scrolling and changing filters do not retry the dropped page");
  const button = retry();
  assert.ok(button);
  await act(async () => {
    button.focus();
    button.click();
    button.click();
  });
  assert.ok(document.activeElement === field);
  await relay.waitFor(() => runRows()[SEARCH_PAGE_SIZE] ?? null, "the recovered Search page");
  assert.deepEqual(runKeys(), keys);
  assert.equal(runRows().at(-1)?.querySelector(".search-palette-row-label")?.textContent, "Synthetic search run 21");
  assert.ok(!failure() && !retry(), "the failure clears once the recovered rows are shown");
  const [first, dropped, retried] = traffic.reads;
  assert.equal(first?.get("cursor"), null);
  assert.ok(dropped?.get("cursor"));
  assert.equal(retried?.toString(), dropped.toString());
  assert.equal(traffic.reads.length, 3, "one manual retry requests the same page once");
  assert.deepEqual(traffic.writes, writesBeforePaging);
  assert.deepEqual(relay.stored.runs(), stored);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);
