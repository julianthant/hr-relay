// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_EID } from "../../../../support/helpers/separations-composition-data.js";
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

function withholdOpenDayStream() {
  const send = globalThis.fetch;
  let held: { readonly day: string; readonly preCancel: () => boolean } | undefined;
  let openDay: string | undefined;
  let cancels = 0;
  const reloads: boolean[] = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const route = new URL(url instanceof Request ? url.url : url);
    if (route.pathname === "/api/v1/commands" && typeof init?.body === "string" && init.body.includes('"type":"cancel"')) cancels += 1;
    const day = /dashboard-day:([^,]+)/u.exec(route.searchParams.get("topics") ?? "")?.[1];
    if (route.pathname !== "/events/v1" || day === undefined) return send(url, init);
    const hold = held;
    const fresh = hold !== undefined && hold.day === day && !new Headers(init?.headers).has("last-event-id");
    if (fresh) reloads.push(hold.preCancel());
    else if (hold === undefined) openDay = day;
    const response = await send(url, init);
    if (fresh || response.body === null) return response;
    return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { if (held === undefined) controller.enqueue(chunk); },
    })), response);
  });
  return {
    hold: (preCancel: () => boolean) => {
      assert.ok(openDay !== undefined, "a day stream is open before Cancel");
      held = { day: openDay, preCancel };
    },
    cancels: () => cancels,
    reloads: () => [...reloads],
  };
}

async function runWaitingOnPerson() {
  const relay = await world.open();
  relay.breakUcpath();
  const failedRunId = await relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    dryRun: true, stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
  await relay.ends(failedRunId, "failed");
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
    await relay.ends(relay.runId, "done");
    assert.match((await relay.waitFor(answeredCard("done"), "the approved card")).textContent ?? "", /Match approved/u);
    const [stored, ...others] = relay.stored.gateAnswers(relay.runId);
    assert.deepEqual(others, []);
    assert.equal(stored?.gateId, "identity-approval");
    assert.partialDeepStrictEqual(stored.answer, { decision: "approved", eid: COMPOSITION_EID, chosenFrom: "checked" });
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
    dayStream.hold(() => queueRowStatus(relay.runId) === before);
    await relay.press(answerCard, /^Cancel run$/u);
    await relay.ends(relay.runId, "cancelled");
    await relay.waitFor(() => document.querySelector(`${cancelledRow} button[aria-label="Rerun"]:enabled`), "Rerun on the cancelled row in the open Queue");
    assert.deepEqual(dayStream.reloads(), [true], "one fresh day stream, opened while this run still showed its pre-Cancel status");
    assert.equal(dayStream.cancels(), 1, "Relay sends Cancel once");
    assert.deepEqual(relay.stored.gateAnswers(relay.runId), []);
    assert.equal(relay.stored.writeIntents(), 0);
  }, 180_000);
});
