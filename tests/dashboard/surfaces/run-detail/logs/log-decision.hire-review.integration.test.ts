// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it } from "vitest";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_TYPE_ID } from "../../../../../src/models/workflows/onboarding/roster.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { JOURNEY_HIRE_EMAIL, JOURNEY_NAMESAKE, JOURNEY_OTHER_PERSON } from "../../../../support/helpers/onboarding-journey-data.js";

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

type Relay = Awaited<ReturnType<typeof world.open>>;
const profileCard = () => document.querySelector<HTMLFormElement>('[data-decision-state="parked"] form[aria-label="Did the I-9 profile save in I-9?"]');
const correctedRow = [JOURNEY_HIRE_EMAIL, JOURNEY_OTHER_PERSON.name, null, null, null];
const hireInput = (email: string) => ({ email, mode: "new-hire", configuredJobEndDate: "06/30/2027" });

async function approveNewHire(relay: Relay) {
  await relay.choose(reviewCard, /^Use existing employee$/u, "File as a new hire");
  await relay.press(reviewCard, /^Confirm$/u);
  await relay.press(confirmDialog, /^File new hire$/u);
}

async function selectRosterRow(relay: Relay, row: number) {
  await relay.pick(rowCard, `People · Row ${String(row)}`);
  await relay.press(rowCard, /^Confirm$/u);
}

async function loseSave(save: "hire" | "profile", duplicate = false) {
  const relay = await startHire(duplicate ? [HIRE_ROW, correctedRow] : [HIRE_ROW]);
  if (duplicate) await selectRosterRow(relay, 2);
  relay.onboarding.loseNext(save);
  await approveNewHire(relay);
  await relay.waitingOnAnswer(relay.runId, "parked-write");
  const [intent] = relay.stored.parkedWrites();
  assert.ok(intent);
  assert.equal(intent.task, save === "profile" ? "i9/create-profile" : "ucpath/create-hire");
  assert.equal(relay.onboarding.saves(), 1);
  return { ...relay, intent };
}

async function rerunHire(relay: Awaited<ReturnType<typeof loseSave>>) {
  const before = relay.stored.runs();
  await relay.show(relay.runId);
  await relay.press(() => document.querySelector('[aria-label="Selected run logs"]'), /^More actions$/u);
  const rerun = await relay.waitFor(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Rerun"), "Rerun");
  await act(async () => { rerun.click(); });
  await relay.press(confirmDialog, /^Next$/u);
  await relay.press(confirmDialog, /^Start (?:live )?run$/u);
  const next = await relay.waitFor(() => relay.stored.runs()[before.length], "the Rerun");
  await relay.waitingOnAnswer(next.runId);
  await relay.show(next.runId);
  await selectRosterRow(relay, 3);
  return next.runId;
}

async function startAnother(relay: Relay, email: string, name: string) {
  const roster = await relay.importSpreadsheet({ name: "New roster", sheet: "People", fields: ONBOARDING_ROSTER_FIELDS, rows: [[email, name, null, null, null]] });
  const runId = await relay.start("onboarding", hireInput(email), { workbookReferences: [roster] });
  await relay.waitingOnAnswer(runId);
  await relay.show(runId);
  return runId;
}

describe("an I-9 profile that may already have saved", () => {
  it("reads a queued Not saved answer and keeps the original attempt when the profile appears late", async () => {
    const relay = await loseSave("profile");
    const { runId, stored, onboarding, intent } = relay;
    await relay.show(runId);
    await relay.waitFor(profileCard, "the parked profile question");
    const choices = await relay.choose(profileCard, /^Choose an answer$/u, "Mark as failed");
    assert.deepEqual(choices, ["Saved in I-9", "Mark as failed"]);
    await relay.answerNotSaved(runId);
    await relay.waitFor(() => stored.parkedWrites().find(row => row.message.includes("will not submit it again")), "the empty I-9 search");
    assert.deepEqual(stored.writes(), [{ task: intent.task, status: "parked", tries: 1 }]);
    assert.equal(onboarding.saves(), 1);
    onboarding.reveal();
    await relay.answerNotSaved(runId);
    await relay.waitFor(() => stored.parkedWrites().find(row => row.message.includes("cannot tell if this run saved it")), "the late match");
    await relay.show(runId);
    await relay.waitFor(profileCard, "the original question after the late match");
    assert.equal(stored.parkedWrites()[0]?.writeIntentId, intent.writeIntentId);
    assert.deepEqual(stored.writes(), [{ task: intent.task, status: "parked", tries: 1 }]);
    assert.equal(stored.writeAttempts().length, 1);
    assert.equal(onboarding.saves(), 1);
  }, 180_000);

  it("stops an already queued profile retry and still saves for another person", async () => {
    const relay = await loseSave("profile");
    const { stored, onboarding, intent, runId } = relay;
    const attempts = stored.writeAttempts();
    relay.restoreEarlierAbsence(intent.writeIntentId, "queued");
    await relay.answerNotSaved(runId);
    await relay.ends(runId, "failed");
    assert.deepEqual(stored.failures().filter(row => row.runId === runId).map(row => row.code), ["EARLIER_SAVE_UNRESOLVED"]);
    assert.deepEqual(stored.writes(), [{ task: intent.task, status: "retryable", tries: 1 }]);
    assert.deepEqual(stored.writeAttempts(), attempts);
    assert.equal(onboarding.saves(), 1);
    await relay.show(runId);
    await relay.waitFor(() => document.body.textContent?.includes("This run may already have saved the I-9 profile.") || undefined, "this run's save");
    assert.ok(document.body.textContent?.includes("Check I-9. Finish this onboarding by hand."));
    assert.ok(!document.body.textContent?.includes("Open the earlier run"));
    assert.ok(!buttonsIn(document).some(button => button.textContent === "Retry step"));
    const other = await startAnother(relay, "another@example.test", JOURNEY_OTHER_PERSON.name);
    await approveNewHire(relay);
    await relay.ends(other, "done");
    await relay.waitFor(answered(/new hire/u), "the other person's confirmed review");
    assert.equal(onboarding.saves(), 2);
    assert.deepEqual(stored.writes().filter(row => row.task === intent.task).map(row => row.status), ["retryable", "committed"]);
  }, 180_000);

  it.each([
    ["profile", "Start"], ["profile", "Rerun"], ["hire", "Start"],
  ] as const)("refuses a corrected profile after an earlier %s absence through %s", async (save, path) => {
    const rerun = path === "Rerun";
    const relay = await loseSave(save, rerun);
    const { stored, onboarding, intent } = relay;
    await relay.markFailed(relay.runId);
    await relay.ends(relay.runId, "failed");
    const next = rerun ? await rerunHire(relay) : await startAnother(relay, JOURNEY_HIRE_EMAIL, JOURNEY_OTHER_PERSON.name);
    const review = await relay.waitFor(reviewCard, "the new hire review");
    assert.ok(review.textContent?.includes("last Other, first Person"));
    relay.restoreEarlierAbsence(intent.writeIntentId, "now");
    const attempts = stored.writeAttempts();
    await approveNewHire(relay);
    await relay.ends(next, "failed");
    assert.deepEqual(stored.failures().filter(row => row.runId === next).map(row => [row.nodeId, row.code]), [["i9-profile-save", "EARLIER_SAVE_UNRESOLVED"]]);
    await relay.show(next);
    await relay.waitFor(() => document.body.textContent?.includes("An earlier run may already have saved this record.") || undefined, "the earlier save warning");
    assert.equal(onboarding.saves(), 1);
    assert.deepEqual(stored.writeAttempts(), attempts);
    assert.deepEqual(stored.writes().at(-1), { task: intent.task, status: "retryable", tries: 1 });
    assert.ok(!buttonsIn(document).some(button => button.textContent === "Retry step"));
  }, 180_000);
});
