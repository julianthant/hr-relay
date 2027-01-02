// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { EXECUTOR_EID } from "../../../support/helpers/executor-sessions.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const LOOKUP = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID };
const world = createRunJourneyWorld();
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
}, 60_000);

const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const feed = () => logs()?.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
const search = () => logs()?.querySelector<HTMLElement>('[role="search"]');
const searchField = () => search()?.querySelector("input");
const answer = () => search()?.querySelector('[role="status"]')?.textContent;
const headerButtons = () => buttonsIn(logs()?.querySelector("header") ?? document).map(button => button.getAttribute("aria-label") ?? button.textContent);

async function pressKey(key: string, shiftKey = false) {
  const field = searchField();
  assert.ok(field);
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })); });
}

function watchSearchRequests(refuse: boolean) {
  const send = globalThis.fetch;
  const queries: (string | null)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.pathname.endsWith("/log-search")) return send(input, init);
    queries.push(url.searchParams.get("q"));
    return refuse ? Promise.reject(new TypeError("fetch failed")) : send(input, init);
  });
  return queries;
}

async function openFinishedLookup() {
  const relay = await world.open();
  const runId = await relay.start("person-lookup", LOOKUP);
  await relay.ends(runId, "done");
  await relay.show(runId);
  await relay.waitFor(() => /Search for person · Done/u.test(feed()?.textContent ?? "") ? true : undefined, "the finished search in the logs");
  return relay;
}

describe("searching the logs of a finished run", () => {
  it("counts the matches, moves between them and closes on Escape", async () => {
    const relay = await openFinishedLookup();
    const queries = watchSearchRequests(false);
    assert.ok(!headerButtons().some(label => /Linked runs|Retry/u.test(label ?? "")), String(headerButtons()));
    const matches = (feed()?.textContent ?? "").match(/· Done/gu)?.length ?? 0;
    assert.ok(matches > 1, feed()?.textContent ?? "");

    const header = logs()?.querySelector("header");
    const still = () => [header?.className, header?.querySelector("h2")?.className, header?.textContent, ...headerButtons().filter(label => !/^View /u.test(label ?? ""))];
    const closed = still();
    await relay.press(logs, /^Search logs$/u);
    assert.equal(document.activeElement === searchField(), true, "the field is ready to type in");
    assert.deepEqual(still(), closed, "the header does not change");
    assert.equal(header?.nextElementSibling === search(), true, "the field floats right after the header");
    await relay.type(logs, "Search logs", "· done");
    await relay.waitFor(() => queries.length === 1 && answer() === `1 of ${String(matches)}` ? true : undefined, "every match counted");
    await pressKey("Enter");
    assert.equal(answer(), `2 of ${String(matches)}`);
    await pressKey("Enter", true);
    assert.equal(answer(), `1 of ${String(matches)}`);

    await relay.type(logs, "Search logs", "· done ");
    assert.equal(answer(), `1 of ${String(matches)}`);
    assert.deepEqual(queries, ["· done"], "a trailing space asks for nothing new");
    await relay.type(logs, "Search logs", "nothing says this");
    await relay.waitFor(() => answer() === "No matches" ? true : undefined, "the empty answer");

    await pressKey("Escape");
    assert.ok(!search(), "Escape closes the search");
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Search logs");
    assert.equal(relay.stored.runs().length, 1);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("says so when the server cannot search and keeps saying it after a trailing space", async () => {
    const relay = await openFinishedLookup();
    const queries = watchSearchRequests(true);
    await relay.press(logs, /^Search logs$/u);
    await relay.type(logs, "Search logs", "person");
    await relay.waitFor(() => answer() === "Search unavailable" ? true : undefined, "the failed search");
    const asked = queries.length;
    await relay.type(logs, "Search logs", "person ");
    assert.equal(answer(), "Search unavailable");
    assert.equal(queries.length, asked);
  }, 180_000);
});
