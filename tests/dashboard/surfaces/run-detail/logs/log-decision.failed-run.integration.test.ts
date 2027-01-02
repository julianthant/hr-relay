// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_EID } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";

const START_DIALOG_DEFAULTS = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true };
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const failureCard = () => document.querySelector<HTMLFormElement>('[data-decision-state="failed"] form');
const runActions = () => document.querySelector<HTMLElement>('[role="group"][aria-label="Run actions"]');
const batchRetry = () => runActions()?.querySelector<HTMLButtonElement>('button[aria-label="Retry"]');
const rerunDialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

it("shows why a run failed and what it was doing, then Retry step starts a run that finishes", async () => {
  const relay = await world.open();
  relay.breakUcpath();
  const failedRunId = await relay.start("person-lookup", { ...START_DIALOG_DEFAULTS, emplId: EXECUTOR_EID });
  await relay.ends(failedRunId, "failed");

  await relay.show(failedRunId);
  const card = await relay.waitFor(failureCard, "the failure card");
  await relay.waitFor(() => buttonsIn(card).find(button => !button.disabled), "the failure card to accept an answer");
  const text = card.textContent ?? "";
  assert.equal(card.querySelector("h4")?.textContent, "Search for person");
  assert.doesNotMatch(document.querySelector('[aria-label="Run logs"]')?.textContent ?? "", /· Failed/u, "the card alone names the failed action");
  assert.match(text, /UCPath search failed\. No changes were made\./u);
  assert.doesNotMatch(text, /While trying to|Last completed|Confirm|Note/u);
  assert.deepEqual(buttonsIn(card).map(button => button.textContent), ["Retry step"]);
  assert.ok(buttonsIn(document.querySelector('[aria-label="Selected run logs"] header') ?? document).every(button => button.textContent !== "Retry step"), "the card owns the answer, not the header");
  assert.ok(card.querySelector("a") === null, "no link to an earlier run");
  assert.equal(relay.stored.writeIntents(), 0);

  relay.repairUcpath();
  await relay.press(failureCard, /^Retry step$/u);
  await relay.waitFor(rerunDialog, "the Rerun dialog");
  await relay.press(rerunDialog, /^Next$/u);
  assert.deepEqual(relay.stored.runs().map(run => run.runId), [failedRunId], "Retry step starts nothing before the operator confirms");
  await relay.press(rerunDialog, /^Start (?:live )?run$/u);
  const retry = await relay.waitFor(() => relay.stored.runs().find(run => run.runId !== failedRunId), "the retried run");
  await relay.ends(retry.runId, "done");
  assert.deepEqual(relay.stored.runs().map(run => run.outcome), ["failed", "done"]);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

it("retries one failed person of a batch from the header and leaves the other alone", async () => {
  const relay = await world.open();
  relay.breakUcpath();
  const [failedRunId, siblingId] = await relay.startBatch("person-lookup",
    [EXECUTOR_EID, "10800001"].map(emplId => ({ ...START_DIALOG_DEFAULTS, emplId })));
  await relay.ends(failedRunId, "failed");
  await relay.ends(siblingId, "failed");

  await relay.show(failedRunId);
  const retry = await relay.waitFor(() => batchRetry()?.disabled === false ? batchRetry() : undefined, "the batch Retry button");
  relay.repairUcpath();
  await act(async () => { retry.click(); });
  const next = await relay.waitFor(() => relay.stored.runs().find(run => ![failedRunId, siblingId].includes(run.runId)), "the retried run");
  await relay.ends(next.runId, "done");
  assert.deepEqual(new Map(relay.stored.runs().map(run => [run.runId, run.outcome])), new Map([[failedRunId, "failed"], [siblingId, "failed"], [next.runId, "done"]]));
  await relay.waitFor(() => batchRetry() ? undefined : true, "Retry to leave the replaced run");
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);

it("shows the served launch reason when Queue Retry is refused without starting or writing", async () => {
  const relay = await world.open("refuse-retry");
  relay.breakUcpath();
  const ids = await relay.startBatch("person-lookup",
    [EXECUTOR_EID, "10800001"].map(emplId => ({ ...START_DIALOG_DEFAULTS, emplId })));
  for (const id of ids) await relay.ends(id, "failed");
  const runs = relay.stored.runs();
  const starts = relay.stored.startOutcomes();
  await relay.show(ids[0]);
  await relay.press(runActions, /^Retry$/u);
  const refusals = () => [...document.querySelectorAll('[data-slot="toast-title"]')].filter(title => title.textContent === "Live new hires cannot be verified");
  await relay.waitFor(() => refusals()[0], "the Retry refusal");
  assert.equal(refusals().length, 1);
  assert.deepEqual(relay.stored.runCommands(ids[0], "retry").map(command => command.state), ["rejected"]);
  assert.deepEqual(relay.stored.runs(), runs);
  assert.deepEqual(relay.stored.startOutcomes(), starts);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

it("withdraws batch Retry while the failed member stays open when the earlier save ends unresolved", async () => {
  const relay = await world.open();
  relay.ucpath.startWithNoTransactions();
  relay.ucpath.loseNextSubmit("not-landed");
  const earlier = await relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
  await relay.waitingOnAnswer(earlier, "parked-write");
  const [save] = relay.stored.parkedWrites();
  assert.ok(save);
  const writes = relay.stored.writes();
  const clicks = relay.ucpath.clicks();
  relay.breakUcpath(save.writeIntentId);
  const member = await relay.start("person-lookup", { ...START_DIALOG_DEFAULTS, emplId: EXECUTOR_EID });
  await relay.ends(member, "failed");
  await relay.groupBatch(relay.stored.batch(member));
  await relay.show(member);
  await relay.waitFor(() => batchRetry()?.disabled === false ? true : undefined, "Retry in the header");
  await relay.waitFor(() => failureCard()?.querySelector("a"), "the link to the earlier run");
  assert.match(failureCard()?.textContent ?? "", /Retry step/u);

  await act(async () => relay.markFailed(earlier));
  await relay.ends(earlier, "failed");
  const { facts } = await relay.queueRow(earlier);
  assert.ok(facts.state === "present");
  assert.deepEqual(facts.value[0], { label: "EID", value: COMPOSITION_EID });
  await relay.waitFor(() => runActions() && !batchRetry() && failureCard()?.textContent?.includes("Check and finish it") ? true : undefined,
    "the open member to lose Retry and show how to finish the save");
  assert.doesNotMatch(failureCard()?.textContent ?? "", /Retry step/u);
  assert.deepEqual(relay.stored.writes(), writes);
  assert.deepEqual(relay.ucpath.clicks(), clicks);
  assert.equal(relay.stored.runs().length, 2);
}, 180_000);
