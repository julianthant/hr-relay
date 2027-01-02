// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";

const LOOKUP = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, emplId: EXECUTOR_EID };
const SEARCH = "Search for person";
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const feed = () => logs()?.querySelector('[aria-label="Run logs"]');
const spinningNotes = () => feed()?.querySelectorAll("svg.lucide-loader-circle.animate-spin");
const step = (state: string) => logs()?.querySelector(`nav[aria-label="Run timeline"] [aria-label^="${SEARCH} · ${state}"]`);
const queueRow = (runId: string) => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"]`);
const duoWait = () => /Duo · (?:\d+m )?\d+s/u.exec(logs()?.textContent ?? "")?.[0];

describe("a run that has not finished", () => {
  it("pauses during a step from the Queue row and finishes after Resume", async () => {
    const relay = await world.open();
    relay.worker.holdSearch();
    const runId = await relay.start("person-lookup", LOOKUP);
    await relay.waitFor(() => relay.worker.searchHeld() ? true : undefined, "the worker to reach the search");
    await relay.show(runId);
    await relay.waitFor(() => step("In progress"), "the search to be in progress");
    const note = await relay.waitFor(() => spinningNotes()?.[0], "the running search note to spin");
    assert.equal(note.nextElementSibling?.textContent, `${SEARCH} · Running`);
    assert.doesNotMatch(logs()?.textContent ?? "", /Paused|will restart/u);
    assert.equal((await relay.queueRow(runId)).facts.state, "absent");

    await relay.press(() => queueRow(runId), /^Pause$/u);
    await relay.waitFor(() => step("Paused"), "the search to show as paused");
    assert.equal(spinningNotes()?.length, 0);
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
    await relay.show(runId);
    await relay.waitFor(() => step("Done"), "the completed search in the reopened logs");
    assert.ok(feed()?.textContent?.includes(`${SEARCH} · Done`));
    assert.equal(spinningNotes()?.length, 0);
    assert.deepEqual(relay.stored.failures(), []);
    assert.equal(relay.stored.writeIntents(), 0);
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
    assert.equal(spinningNotes()?.length, 0);
    const first = await relay.waitFor(duoWait, "the time spent waiting");
    await relay.waitFor(() => duoWait() !== first ? true : undefined, "the wait to count up");
    assert.deepEqual(relay.stored.runs().map(run => run.outcome), [null]);

    relay.worker.approveDuo();
    await relay.ends(runId, "done");
    await relay.waitFor(() => step("Done"), "the search to show as done");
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
