// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON } from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_RECEIPT } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

it("keeps UCPath findings and the saved transaction in one question without another submit", async () => {
  const relay = await world.open();
  relay.ucpath.loseNextSubmit("landed");
  const run = await relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
    stepOmissions: [KRONOS_DONE_BY_HAND],
  });
  await relay.waitingOnAnswer(run, "parked-write");
  await relay.show(run);
  const card = () => document.querySelector<HTMLFormElement>('form[aria-label="Did the termination save in UCPath?"]');
  const input = await relay.waitFor(() => card()?.querySelector<HTMLInputElement>("input:enabled"), "the transaction number");
  const logs = input.closest('[aria-label="Selected run logs"]');
  assert.ok(logs);
  assert.equal(logs.querySelectorAll("form").length, 1);
  const findings = logs.querySelector('[aria-label="UCPath found transactions"]');
  assert.ok(findings && findings.closest("form") === card());
  assert.ok(findings.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING);
  const clicks = [UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON].map(String);
  assert.deepEqual(relay.ucpath.clicks(), clicks);
  await relay.type(card, "Transaction number", COMPOSITION_RECEIPT);
  await relay.press(card, new RegExp(`^Saved as ${COMPOSITION_RECEIPT}$`, "u"));
  await relay.press(() => document.querySelector('[role="alertdialog"], [role="dialog"]'), /^It saved$/u);
  await relay.ends(run, "done");
  await relay.waitFor(() => card()?.querySelector('[data-answered="done"]'), "the saved answer");
  assert.match(card()?.textContent ?? "", /Saved in UCPath/u);
  assert.equal(card()?.querySelector('[data-answered="done"] span span')?.textContent, `Saved in UCPath · ${COMPOSITION_RECEIPT}`);
  assert.deepEqual(relay.stored.writes().find(write => write.task === "ucpath/create-termination"), { task: "ucpath/create-termination", status: "committed", tries: 1 });
  assert.deepEqual(relay.ucpath.transactions(), [COMPOSITION_RECEIPT]);
  assert.deepEqual(relay.ucpath.clicks(), clicks);
}, 180_000);
