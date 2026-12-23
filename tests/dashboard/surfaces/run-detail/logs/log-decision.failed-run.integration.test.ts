// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { EXECUTOR_EID } from "../../../../support/helpers/executor-sessions.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";

const START_DIALOG_DEFAULTS = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true };
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const failureCard = () => document.querySelector<HTMLFormElement>('[data-decision-state="failed"] form');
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
  assert.match(text, /UCPath search failed\. No changes were made\./u);
  assert.equal(text.split("Search for person").length - 1, 1, "the card names the failed action once");
  assert.doesNotMatch(text, /While trying to/u);
  assert.doesNotMatch(text, /Last completed|Confirm|Note/u);
  assert.deepEqual(buttonsIn(card).map(button => button.textContent), ["Retry step"]);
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
