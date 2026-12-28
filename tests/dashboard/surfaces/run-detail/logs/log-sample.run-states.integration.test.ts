// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { formatDuration } from "../../../../../src/dashboard/lib/date-format.js";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";

const LOOKUP = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID };
const SEARCH = "Search for person";
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const step = (state: string) => logs()?.querySelector(`nav[aria-label="Run timeline"] [aria-label^="${SEARCH} · ${state}"]`);
const queueRow = (runId: string) => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"]`);
const mark = (runId: string, status: string) => queueRow(runId)?.querySelector(`[data-queue-mark="${status}"]`);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
function duoWait() {
  const stage = step("Duo");
  const line = stage?.querySelector('.log-word + [aria-hidden="true"] + .log-meta');
  const seconds = line?.querySelector("time")?.dateTime.match(/^PT(\d+)S$/u);
  if (!seconds || !line?.textContent?.startsWith("Duo · ")) return undefined;
  const value = Number(seconds[1]);
  assert.equal(line.textContent, `Duo · ${formatDuration(value)}`);
  const duration = line.querySelector("time")?.parentElement;
  assert.ok(duration?.id && stage?.getAttribute("aria-labelledby")?.split(" ").includes(duration.id));
  return { seconds: value, text: line.textContent };
}

function assertDuoTimeline(text: string) {
  assert.equal(step("Duo")?.getAttribute("aria-current"), "step");
  const panel = logs();
  assert.ok(panel);
  assert.equal(panel.querySelectorAll("nav [data-duo-wait]").length, 1);
  assert.equal(step("Duo")?.querySelector(".log-word")?.textContent, SEARCH);
  assert.equal(text.match(/Duo ·/gu)?.length, 1);
  const header = panel.querySelector("header");
  assert.ok(header);
  assert.ok(header.querySelector("h2")?.textContent);
  assert.doesNotMatch(header.textContent ?? "", /Needs Duo/u);
  assert.ok(header.querySelector(".log-status:empty"));
  assert.doesNotMatch(panel.querySelector('[aria-label="Run logs"]')?.textContent ?? "", /Duo ·/u);
  const times = panel.querySelectorAll('[aria-label="Run logs"] time');
  assert.ok(times.length);
  for (const time of times) assert.match(time.textContent ?? "", /^\d{1,2}:\d{2}:\d{2}(?: [AP]M)?$/u);
}

async function openHeldLookup() {
  const relay = await world.open();
  relay.worker.holdSearch();
  const runId = await relay.start("person-lookup", LOOKUP);
  await relay.waitFor(() => relay.worker.searchHeld() ? true : undefined, "the worker to reach the search");
  await relay.show(runId);
  await relay.waitFor(() => step("In progress"), "the search to be in progress");
  return { relay, runId };
}

describe("a run that has not finished", () => {
  it("pauses during a step from the Queue row and finishes after Resume", async () => {
    const { relay, runId } = await openHeldLookup();
    assert.doesNotMatch(logs()?.textContent ?? "", /Paused|will restart/u);
    assert.equal((await relay.queueRow(runId)).facts.state, "absent");

    await relay.press(() => queueRow(runId), /^Pause$/u);
    await relay.waitFor(() => step("Paused"), "the search to show as paused");
    assert.deepEqual(relay.stored.runs(), [{ runId, state: "queued", outcome: null }], "the paused run waits in the queue");
    relay.worker.releaseSearch();

    await relay.press(() => queueRow(runId), /^Resume$/u);
    await relay.ends(runId, "done");
    await relay.waitFor(() => step("Done"), "the search to show as done");
    assert.doesNotMatch(logs()?.textContent ?? "", /Paused/u);
    const { facts } = await relay.queueRow(runId);
    assert.ok(facts.state === "present");
    assert.deepEqual(facts.value[0], { label: "EID", value: EXECUTOR_EID });
    assert.deepEqual(facts.value[1], { label: "HR status", value: "Active", groupable: true });
    assert.equal(relay.stored.runs().length, 1, "Resume continues the same run");
    assert.deepEqual(relay.stored.failures(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("shows Cancelling until the busy worker acknowledges the cancel, then stays cancelled", async () => {
    const { relay, runId } = await openHeldLookup();
    await relay.waitFor(() => mark(runId, "running"), "the Queue row to show the run as running");

    relay.worker.freeze();
    try {
      await relay.waitFor(() => relay.worker.frozen() ? true : undefined, "the worker to stop responding");
      await relay.press(() => queueRow(runId), /^Cancel run$/u);
      await relay.press(dialog, /^Cancel the run$/u);
      await relay.waitFor(() => mark(runId, "cancelling"), "the Queue row to wait for the worker");
      assert.ok(!mark(runId, "cancelled"));
      assert.deepEqual(relay.stored.runs(), [{ runId, state: "running", outcome: null }], "the cancel waits for the worker");
      assert.equal(relay.stored.runProcesses(runId).settledBy, undefined);
    } finally { relay.worker.thaw(); }

    await relay.ends(runId, "cancelled");
    await relay.waitFor(() => mark(runId, "cancelled"), "the Queue row to show the cancelled run");
    const { admittedBy, searchedBy, settledBy } = relay.stored.runProcesses(runId);
    assert.ok(searchedBy !== undefined && searchedBy !== admittedBy, "a worker held the search");
    assert.equal(settledBy, searchedBy, "that worker acknowledged the cancel");
    await relay.show(runId);
    await relay.waitFor(() => mark(runId, "cancelled"), "the cancelled run after a reload");
    assert.ok(!mark(runId, "cancelling"));
    assert.deepEqual(relay.stored.runs(), [{ runId, state: "terminal", outcome: "cancelled" }]);
    assert.deepEqual(relay.stored.failures(), []);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.equal(relay.stored.writeAttempts().length, 0);
  }, 180_000);

  it("asks for the Duo push at the step that signs in, counts the wait, then finishes", async () => {
    const relay = await world.open();
    relay.worker.askForDuo();
    const runId = await relay.start("person-lookup", LOOKUP);
    await relay.show(runId);
    await relay.waitFor(() => step("Duo"), "the search to wait for Duo");
    const text = logs()?.textContent ?? "";
    assert.match(text, /Approve the Duo push on your phone to sign in to UCPath\./u);
    assert.doesNotMatch(text, /· Running/u);
    const first = await relay.waitFor(duoWait, "the time spent waiting");
    assertDuoTimeline(text);
    await relay.waitFor(() => {
      const next = duoWait();
      return next && next.seconds > first.seconds && next.text !== first.text ? true : undefined;
    }, "the wait to count up");
    assert.match(logs()?.textContent ?? "", /Approve the Duo push on your phone to sign in to UCPath\./u);
    assert.deepEqual(relay.stored.runs().map(run => run.outcome), [null]);

    relay.worker.approveDuo();
    await relay.ends(runId, "done");
    await relay.waitFor(() => step("Done"), "the search to show as done");
    assert.ok(!step("Duo"));
    assert.equal(logs()?.querySelectorAll("[data-duo-wait]").length, 0);
    assert.doesNotMatch(logs()?.textContent ?? "", /Approve the Duo push|Duo ·/u);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("says in the header that Duo is not set up and leaves the run queued", async () => {
    const relay = await world.open();
    relay.worker.removeDuoSetup();
    const runId = await relay.start("person-lookup", LOOKUP);
    await relay.show(runId);
    const notice = await relay.waitFor(() => logs()?.querySelector("header [data-run-notices]")?.textContent || undefined, "the reason the run cannot start");
    assert.equal(notice, "Duo isn't set up. Set it up in Settings.");
    assert.deepEqual(relay.stored.runs(), [{ runId, state: "queued", outcome: null }]);
    assert.deepEqual(relay.stored.failures(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});
