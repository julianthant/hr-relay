// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it } from "vitest";
import { previewPerson } from "../../../scripts/seeds/interactive-people.js";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";
import { startRehearsal } from "./interactive-rehearsal.js";

const SLOW = previewPerson({ name: "Synthetic Dana" });
const FAILS_FIRST = previewPerson({ name: "Synthetic Ivy" });
const SEARCH = "Search for person";
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const queueRow = (runId: string) => document.querySelector<HTMLElement>(`[data-demo-row-id="${runId}"]`);
const mark = (runId: string, status: string) => queueRow(runId)?.querySelector(`[data-queue-mark="${status}"]`);
const logs = () => document.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
const step = (state: string) => logs()?.querySelector(`nav[aria-label="Run timeline"] [aria-label^="${SEARCH} · ${state}"]`);
const failureCard = () => document.querySelector<HTMLElement>('[data-decision-state="failed"] form');

async function openRehearsal() {
  const relay = await world.openHost(startRehearsal, () => createElement(EnvironmentLabel, null, createElement(DashboardApp)));
  await relay.show();
  assert.deepEqual(await relay.client.environment(), { kind: "installed", profile: "development", scenario: "everyday", interactive: true });
  assert.deepEqual(relay.started(), []);
  return relay;
}
type Relay = Awaited<ReturnType<typeof openRehearsal>>;

async function confirmStart(relay: Relay, known: readonly string[]) {
  await relay.press(dialog, /^Next$/u);
  assert.deepEqual(relay.started().map(run => run.runId), known, "nothing starts before the operator confirms");
  await relay.press(dialog, /^Start (?:live )?run$/u);
  const run = await relay.waitFor(() => relay.started().find(candidate => !known.includes(candidate.runId)), "the started run");
  await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
  return run.runId;
}

async function startLookup(relay: Relay, emplId: string) {
  const known = relay.started().map(run => run.runId);
  await relay.press(() => document, /^Start run$/u);
  await relay.press(dialog, /^Person Lookup$/u);
  await relay.type(dialog, "Employee IDs or names", emplId);
  const runId = await confirmStart(relay, known);
  await relay.waitFor(() => queueRow(runId), "the run's Queue row");
  return runId;
}

async function openLogs(relay: Relay, runId: string) {
  const open = await relay.waitFor(() => queueRow(runId)?.querySelector<HTMLButtonElement>("[data-queue-open]"), "the Queue row to open");
  await act(async () => { open.click(); });
}

async function cancel(relay: Relay, runId: string) {
  await relay.press(() => queueRow(runId), /^Cancel run$/u);
  await relay.press(dialog, /^Cancel the run$/u);
}

const stored = (relay: Relay, runId: string, state: string) =>
  relay.waitFor(() => relay.started().find(run => run.runId === runId && run.state === state), `run ${runId} to be stored as ${state}`);

it("pauses, resumes and cancels a held Person Lookup from the Queue, then cancels one that waits in the queue", async () => {
  const relay = await openRehearsal();
  const held = await startLookup(relay, SLOW.emplId);
  await relay.waitFor(() => mark(held, "running"), "the Queue row to show the run as running");
  await openLogs(relay, held);
  await relay.waitFor(() => step("In progress"), "the search to be in progress");
  await relay.waitFor(() => logs()?.querySelector('[aria-label="Run logs"] time'), "a line in the run's logs");

  await relay.press(() => queueRow(held), /^Pause$/u);
  await relay.waitFor(() => step("Paused"), "the search to show as paused");
  await stored(relay, held, "queued");

  await relay.press(() => queueRow(held), /^Resume$/u);
  await relay.waitFor(() => step("In progress"), "the search to run again");
  await stored(relay, held, "running");
  assert.equal(relay.started().length, 1, "Resume continues the same run");

  await cancel(relay, held);
  await relay.ends(held, "cancelled");
  const { admittedBy, searchedBy, settledBy } = relay.stored.runProcesses(held);
  assert.ok(searchedBy !== undefined && searchedBy !== admittedBy, "a worker held the search");
  assert.equal(settledBy, searchedBy, "that worker acknowledged the cancel");
  await relay.waitFor(() => mark(held, "cancelled"), "the Queue row to show the cancelled run");

  await relay.show();
  const waiting = await startLookup(relay, SLOW.emplId);
  await relay.press(() => queueRow(waiting), /^Pause$/u);
  await relay.waitFor(() => queueRow(waiting)?.querySelector("[data-queue-mark]")?.textContent === "Paused" ? true : undefined, "the second run to pause");
  await stored(relay, waiting, "queued");
  await cancel(relay, waiting);
  await relay.ends(waiting, "cancelled");

  assert.deepEqual(relay.started(), [held, waiting].map(runId => ({ runId, state: "terminal", outcome: "cancelled" })));
  assert.deepEqual(relay.stored.failures().filter(failure => [held, waiting].includes(failure.runId)), []);
  relay.assertNoNewWrites();
}, 180_000);

it("shows why the first Person Lookup failed, then Retry step starts a run that finishes", async () => {
  const relay = await openRehearsal();
  const failed = await startLookup(relay, FAILS_FIRST.emplId);
  await relay.ends(failed, "failed");
  await relay.waitFor(() => mark(failed, "failed"), "the Queue row to show the failure");
  await openLogs(relay, failed);
  const card = await relay.waitFor(failureCard, "the failure card");
  assert.match(card.textContent ?? "", /UCPath search failed\. No changes were made\./u);
  assert.deepEqual(relay.stored.failures().filter(failure => failure.runId === failed).map(failure => failure.code), ["PERSON_LOOKUP_UCPATH_SEARCH_FAILED"]);

  await relay.press(failureCard, /^Retry step$/u);
  const retried = await confirmStart(relay, [failed]);
  await relay.ends(retried, "done");

  await relay.show(retried);
  await relay.waitFor(() => step("Done"), "the finished search after a reload");
  const { facts } = await relay.queueRow(retried);
  assert.ok(facts.state === "present");
  assert.deepEqual(facts.value[0], { label: "EID", value: FAILS_FIRST.emplId });
  assert.deepEqual(facts.value[1], { label: "HR status", value: "Active", groupable: true });
  assert.deepEqual(relay.started(), [
    { runId: failed, state: "terminal", outcome: "failed" },
    { runId: retried, state: "terminal", outcome: "done" },
  ]);
  assert.deepEqual(relay.stored.failures().filter(failure => failure.runId === retried), []);
  relay.assertNoNewWrites();
}, 180_000);
