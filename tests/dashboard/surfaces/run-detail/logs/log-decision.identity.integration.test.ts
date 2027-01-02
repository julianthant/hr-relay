// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it } from "vitest";
import { ucpathPendingTransactionSetDigest } from "../../../../../src/models/systems/ucpath/delete-pending-terminations.js";
import { readRunPreviewResult, RunResultRecordSchema } from "../../../../../src/models/run/result.js";
import { withholdOpenDayStream } from "../../../../support/helpers/dashboard/held-day-stream.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_EID, compositionPendingSet } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const failureCard = () => document.querySelector<HTMLFormElement>('[data-decision-state="failed"] form');
const answerCard = () => document.querySelector<HTMLFormElement>('form[aria-label="Is this the right person?"]');
const answeredCard = (answer: "done" | "rejected") => () => document.querySelector<HTMLElement>(`[data-decision-state][data-answered="${answer}"]`);
const confirmDialog = () => document.querySelector<HTMLElement>('[role="alertdialog"], [role="dialog"]');
const timeline = () => document.querySelector<HTMLElement>('nav[aria-label="Run timeline"]');

const queueRowStatus = (runId: string) => {
  const label = document.querySelector(`[data-demo-row-id="${runId}"]`)?.getAttribute("aria-label");
  return label?.slice(label.lastIndexOf(" — ") + 3).split(" · ")[0];
};

async function runWaitingOnPerson() {
  const relay = await world.open();
  relay.ucpath.startWithNoTransactions();
  relay.breakUcpath();
  const failedRunId = await relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    dryRun: true, stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
  await relay.ends(failedRunId, "failed");
  assert.deepEqual(relay.stored.failures().filter(row => row.runId === failedRunId).map(({ nodeId, code }) => ({ nodeId, code })),
    [{ nodeId: "job-summary", code: "EMPLOYEE_NOT_FOUND" }]);
  relay.repairUcpath();
  await relay.show(failedRunId);
  const failed = await relay.waitFor(failureCard, "the failure card");
  assert.ok(buttonsIn(failed).find(button => button.textContent === "Confirm")?.disabled, "an empty Employee ID cannot be sent");
  await relay.type(failureCard, "Employee ID", ` ${COMPOSITION_EID} `);
  await relay.press(failureCard, /^Confirm$/u);
  await relay.waitFor(confirmDialog, "the new Employee ID to be confirmed");
  assert.equal(relay.stored.runs().length, 1, "no run starts before the operator confirms");
  await relay.press(confirmDialog, /^Enter EID$/u);
  const { runId } = await relay.waitFor(() => relay.stored.runs().find(run => run.runId !== failedRunId), "the run with the typed Employee ID");
  await relay.waitingOnAnswer(runId);
  await relay.show(runId);
  const card = await relay.waitFor(answerCard, "the person to confirm");
  await relay.waitFor(() => buttonsIn(card).find(button => button.textContent === "Confirm" && !button.disabled), "the card to accept an answer");
  return { ...relay, runId, card };
}

describe("a separation whose Employee ID the operator typed", () => {
  it("shows who UCPath found and finishes the dry run once the operator approves", async () => {
    const relay = await runWaitingOnPerson();
    const text = relay.card.textContent ?? "";
    assert.match(text, /Using the Employee ID you entered\./u);
    assert.match(text, /••••0000/u);
    assert.ok(!text.includes(COMPOSITION_EID), "the card masks the Employee ID");
    assert.deepEqual(buttonsIn(relay.card).map(button => button.textContent), ["Approve match", "Confirm", "Cancel run"]);
    const headerButtons = [...document.querySelectorAll('[aria-label="Selected run logs"] header button')].map(button => button.textContent ?? "");
    assert.deepEqual(headerButtons.filter(label => /review|resolve|approve|reject/iu.test(label)), [], "only the card offers the answer");
    assert.doesNotMatch((await relay.waitFor(timeline, "the run timeline")).innerHTML, /In progress/u);

    await relay.press(answerCard, /^Confirm$/u);
    assert.match((await relay.waitFor(confirmDialog, "the approval to be confirmed")).textContent ?? "", /Using the Employee ID you entered\./u);
    assert.deepEqual(relay.stored.gateAnswers(relay.runId), [], "nothing is stored before the operator confirms");
    await relay.press(confirmDialog, /^Approve$/u);
    try {
      await relay.ends(relay.runId, "done");
    } catch (cause) {
      const failures = relay.stored.failures().filter(row => row.runId === relay.runId).map(({ nodeId, code }) => ({ nodeId, code }));
      throw new Error(`Approved separation failed at ${JSON.stringify(failures)}`, { cause });
    }
    assert.match((await relay.waitFor(answeredCard("done"), "the approved card")).textContent ?? "", /Match approved/u);
    const [stored, ...others] = relay.stored.gateAnswers(relay.runId);
    assert.deepEqual(others, []);
    assert.equal(stored?.gateId, "identity-approval");
    assert.partialDeepStrictEqual(stored.answer, { decision: "approved", eid: COMPOSITION_EID, chosenFrom: "checked" });
    const preview = readRunPreviewResult(RunResultRecordSchema.parse(relay.stored.result(relay.runId)));
    assert.ok(preview && preview.externalCommit === "none");
    assert.deepEqual(preview.steps.find(step => step.nodeId === "dates"), { nodeId: "dates", state: "not-run", reason: "operator-asserted" });
    const sweep = preview.steps.find(step => step.nodeId === "clear-pending");
    assert.ok(sweep?.state === "transaction-preview");
    assert.deepEqual(sweep.preview.outcome, { state: "already-present", proofSource: "live-probe" });
    assert.partialDeepStrictEqual(sweep.preview.probe, { state: "present", proof: { value: {
      setDigest: ucpathPendingTransactionSetDigest(compositionPendingSet([])),
      emplId: COMPOSITION_EID, selectedTransactionIds: "none", protectedTransactionIds: "none", scannedRowCount: 0,
    } } });
    assert.deepEqual(relay.ucpath.clicks(), []);
    assert.deepEqual(relay.ucpath.transactions(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("stops the run without a write when the operator rejects", async () => {
    const relay = await runWaitingOnPerson();
    await relay.choose(answerCard, /^Approve match$/u, "Reject match");
    await relay.press(answerCard, /^Confirm$/u);
    await relay.ends(relay.runId, "failed");
    assert.match((await relay.waitFor(answeredCard("rejected"), "the rejected card")).textContent ?? "", /Match rejected/u);
    const answers = relay.stored.gateAnswers(relay.runId);
    assert.equal(answers.length, 1);
    assert.partialDeepStrictEqual(answers[0]?.answer, { decision: "rejected", reason: "Rejected in Logs" });
    assert.equal(relay.stored.writeIntents(), 0);
    assert.match((await relay.waitFor(failureCard, "the reason the run stopped")).textContent ?? "", /The person match was rejected\..*No changes were made\./u);
  }, 180_000);

  it("ends the run at once from Cancel run and ignores Escape", async () => {
    const relay = await runWaitingOnPerson();
    await act(async () => { relay.card.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await relay.waitingOnAnswer(relay.runId);
    await relay.press(answerCard, /^Cancel run$/u);
    assert.ok(confirmDialog() === null, "the card asks for no second confirmation");
    await relay.ends(relay.runId, "cancelled");
    const cancelledRow = `[data-demo-row-id="${relay.runId}"][aria-label*=" — cancelled"]`;
    await relay.waitFor(() => document.querySelector(cancelledRow), "the open Queue to show Cancelled for this run");
    assert.deepEqual(relay.stored.gateAnswers(relay.runId), []);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);

  it("reloads the open Queue once when the cancelled row does not arrive", async () => {
    const dayStream = withholdOpenDayStream();
    const relay = await runWaitingOnPerson();
    const cancelledRow = `[data-demo-row-id="${relay.runId}"][aria-label*=" — cancelled"]`;
    const before = await relay.waitFor(() => queueRowStatus(relay.runId), "this run in the open Queue");
    assert.ok(!before.startsWith("cancel"), "the run is not cancelled before Cancel run");
    dayStream.hold(() => queueRowStatus(relay.runId));
    await relay.press(answerCard, /^Cancel run$/u);
    await relay.ends(relay.runId, "cancelled");
    await relay.waitFor(() => document.querySelector(`${cancelledRow} button[aria-label="Rerun"]:enabled`), "Rerun on the cancelled row in the open Queue");
    const [shown, ...laterReloads] = dayStream.reloads();
    assert.deepEqual(laterReloads, [], "one fresh day stream after Cancel");
    assert.ok(shown?.[0] === before && shown.every(status => status === before || status === undefined),
      `until the reload, this run's Queue row showed only its pre-Cancel status: ${JSON.stringify(shown)}`);
    assert.equal(dayStream.cancels(), 1, "Relay sends Cancel once");
    assert.deepEqual(relay.stored.gateAnswers(relay.runId), []);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});
