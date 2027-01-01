// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_TYPE_ID } from "../../../../../src/models/workflows/onboarding/roster.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { JOURNEY_HIRE_EMAIL, JOURNEY_NAMESAKE } from "../../../../support/helpers/onboarding-journey-data.js";

const TRANSACTION = "T009000001";
const HIRE_ROW = [JOURNEY_HIRE_EMAIL, "Fixture Marie Hire", "Fix Hire", null, null];
const SECOND_ROW = [JOURNEY_HIRE_EMAIL, "Second Hire", null, null, null];
const world = createRunJourneyWorld("synthetic-onboarding");
afterEach(world.cleanup, 60_000);

const card = (title: string) => () => document.querySelector<HTMLFormElement>(`[data-decision-state="review"] form[aria-label="${title}"]`);
const rowCard = card("Which row should Relay use?");
const reviewCard = card("Review before writing");
const confirmDialog = () => document.querySelector<HTMLElement>('[role="alertdialog"], [role="dialog"]');
const answered = (text: RegExp) => () => [...document.querySelectorAll('[data-answered="done"]')].find(node => text.test(node.textContent ?? ""));
const confirmDisabled = (scope: () => ParentNode | null) => buttonsIn(scope() ?? document).find(button => button.textContent === "Confirm")?.disabled;
const chosenRows = () => [...rowCard()?.querySelectorAll('[role="radio"]') ?? []].filter(node => node.getAttribute("aria-checked") === "true").map(node => node.getAttribute("aria-label"));

async function startHire(rows: readonly (readonly (string | null)[])[]) {
  const relay = await world.open();
  const roster = await relay.importSpreadsheet({ name: "Onboarding roster", sheet: "People", fields: ONBOARDING_ROSTER_FIELDS, rows });
  const runId = await relay.start("onboarding", { email: JOURNEY_HIRE_EMAIL, mode: "new-hire", configuredJobEndDate: "06/30/2027" }, { workbookReferences: [roster] });
  await relay.waitingOnAnswer(runId);
  await relay.show(runId);
  return { ...relay, runId, roster, rosterRows: () => relay.spreadsheetRows(roster.libraryId) };
}

describe("a hire the operator reviews before anything is filed", () => {
  it("shows the saved roster and worksheet in Queue Rerun without starting or writing", async () => {
    const relay = await startHire([HIRE_ROW]);
    const { runId, roster, stored } = relay;
    await relay.press(reviewCard, /^Cancel run$/u);
    await relay.ends(runId, "cancelled");
    const savedRuns = stored.runs();
    assert.equal(savedRuns.length, 2);
    assert.deepEqual(savedRuns[0], { runId, state: "terminal", outcome: "cancelled" });
    assert.equal(savedRuns[1]?.state, "terminal");
    assert.equal(savedRuns[1]?.outcome, "done");
    const rowSelector = `[data-demo-row-id="${runId}"]`;
    await relay.waitFor(() => document.querySelector(`${rowSelector} button[aria-label="Rerun"]:enabled`), "Rerun on the cancelled hire before reopening");
    await relay.show(runId);
    await relay.press(() => document.querySelector(rowSelector), /^Rerun$/u);

    const row = await relay.queueRow(runId);
    assert.equal((await relay.client.readProfileSession()).state, "active");
    const response = await relay.client.rerunValues({ runId, expectedVersion: row.rowRevision });
    assert.ok(response.state === "available", response.state === "refused" ? response.code : "Expected saved Rerun values");
    assert.equal(response.snapshot.retainedSteps, undefined);
    assert.deepEqual(response.snapshot.spreadsheets, [{ typeId: ONBOARDING_ROSTER_TYPE_ID, libraryId: roster.libraryId, sheetId: roster.sheetId }]);
    await relay.press(confirmDialog, /^Onboarding roster worksheets, People$/u);
    const worksheet = await relay.waitFor(() => document.querySelector('[aria-label="Onboarding roster worksheets"] [role="menuitemcheckbox"]'), "the saved worksheet in Rerun");
    assert.equal(worksheet.textContent, "People");
    assert.equal(worksheet.getAttribute("aria-checked"), "true");
    assert.equal(worksheet.getAttribute("aria-disabled"), "true");
    assert.deepEqual(stored.runs(), savedRuns);
    assert.equal(stored.writeIntents(), 0);
    assert.deepEqual(await relay.rosterRows(), [HIRE_ROW]);
  }, 180_000);

  it("asks which roster row to use, then files under the existing person the operator picks", async () => {
    const relay = await startHire([HIRE_ROW, SECOND_ROW]);
    await relay.waitFor(() => rowCard()?.querySelector("input:enabled"), "the row question to accept an answer");
    assert.match(rowCard()?.textContent ?? "", /Fixture Marie Hire.*Second Hire/u);
    assert.deepEqual(chosenRows(), []);
    assert.equal(confirmDisabled(rowCard), true);
    await relay.type(rowCard, "Enter row number", "9");
    assert.equal(confirmDisabled(rowCard), true, "a row that was not offered cannot be sent");
    await relay.type(rowCard, "Enter row number", "3");
    assert.deepEqual(chosenRows(), ["Enter row number"]);
    assert.equal(confirmDisabled(rowCard), false);
    await relay.pick(rowCard, "People · Row 2");
    assert.deepEqual(chosenRows(), ["People · Row 2"]);
    assert.equal(rowCard()?.querySelector("input")?.value, "", "picking a row clears the typed number");
    assert.deepEqual(relay.stored.gateAnswers(relay.runId), [], "nothing is stored before the operator confirms");
    await relay.press(rowCard, /^Confirm$/u);

    await relay.waitFor(() => reviewCard()?.querySelector('[role="radio"]:enabled'), "the hire review to accept an answer");
    const review = reviewCard()?.textContent ?? "";
    assert.ok(review.includes("Legal: last Hire, first Fixture, middle Marie · Preferred: last Hire, first Fix"), review);
    assert.ok(review.includes("UCPath: 2 matches, 0 confirmed"), review);
    assert.match(review, /Hire, Fixture.*••••0002/u);
    assert.ok(!review.includes(JOURNEY_NAMESAKE.emplId), "the review masks the Employee ID");
    assert.equal(relay.stored.writeIntents(), 0);
    assert.equal(confirmDisabled(reviewCard), true);
    await relay.pick(reviewCard, JOURNEY_NAMESAKE.name);
    await relay.press(reviewCard, /^Confirm$/u);
    await relay.press(confirmDialog, /^Use this employee$/u);
    await relay.ends(relay.runId, "done");

    await relay.waitFor(answered(/Use existing employee/u), "the answered hire review");
    assert.deepEqual(relay.stored.gateAnswers(relay.runId).map(answer => answer.gateId), ["roster-choice", "hire-review"]);
    assert.deepEqual(relay.stored.gateAnswers(relay.runId)[1]?.answer, { decision: "existing-person", emplId: JOURNEY_NAMESAKE.emplId, confirmedBy: "operator" });
    assert.deepEqual(relay.stored.writes(), [{ task: "ucpath/create-hire", status: "committed", tries: 1 }]);
    assert.deepEqual(await relay.rosterRows(), [[...HIRE_ROW.slice(0, 3), JOURNEY_NAMESAKE.emplId, TRANSACTION], SECOND_ROW]);
  }, 180_000);

  it("files a new hire only after the operator rules out every UCPath match", async () => {
    const relay = await startHire([HIRE_ROW]);
    assert.deepEqual(await relay.choose(reviewCard, /^Use existing employee$/u, "File as a new hire"), ["Use existing employee", "File as a new hire"]);
    await relay.press(reviewCard, /^Confirm$/u);
    assert.match((await relay.waitFor(confirmDialog, "the new hire to be confirmed")).textContent ?? "", /Rules out all 2 UCPath matches\./u);
    assert.deepEqual(relay.stored.gateAnswers(relay.runId), []);
    assert.equal(relay.stored.writeIntents(), 0, "nothing is written before the operator confirms");
    await relay.press(confirmDialog, /^File new hire$/u);
    await relay.ends(relay.runId, "done");

    await relay.waitFor(answered(/new hire/u), "the answered hire review");
    assert.deepEqual(relay.stored.gateAnswers(relay.runId).map(answer => answer.answer), [{ decision: "new-hire", ruledOut: ["10800001", "10800002"] }]);
    assert.deepEqual(relay.stored.writes(), ["i9/create-profile", "i9/create-remote-record", "ucpath/create-hire"].map(task => ({ task, status: "committed", tries: 1 })));
    assert.deepEqual(await relay.rosterRows(), [[...HIRE_ROW.slice(0, 4), TRANSACTION]]);
  }, 180_000);
});
