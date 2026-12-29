// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { ONBOARDING_ROSTER_FIELDS, OnboardingRosterChoiceSchema } from "../../../../../src/models/workflows/onboarding/roster.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { JOURNEY_HIRE_EMAIL } from "../../../../support/helpers/onboarding-journey-data.js";

const NEXT_EMAIL = "next.hire@example.test";
const FIRST = '"Roster A" · People · Row 12';
const SECOND = '"Roster B" · People · Row 8';
const row = (email: string, fullName: string) => [email, fullName, null, null, null];
const others = (count: number, list: string) => Array.from({ length: count }, (_, index) => row(`${list}${String(index)}@example.test`, "Another Hire"));
const ROSTER_A = [...others(10, "a"), row(JOURNEY_HIRE_EMAIL, "Fixture Marie Hire"), row(NEXT_EMAIL, "Next Hire")];
const ROSTER_B = [...others(6, "b"), row(JOURNEY_HIRE_EMAIL, "Fixture Maria Hire"), row(NEXT_EMAIL, "Nest Hire")];
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const card = () => document.querySelector<HTMLFormElement>('[data-decision-state="review"] form[aria-label="Which row should Relay use?"]');
const reviewCard = () => document.querySelector('[data-decision-state="review"] form[aria-label="Review before writing"]');
const runHeader = () => document.querySelector('section[aria-label="Selected run logs"] header');
const runData = () => document.querySelector('[role="region"][aria-label="Run data"]');
const lines = (table: string, scope: ParentNode | null) => [...scope?.querySelectorAll("table") ?? []]
  .filter(node => node.getAttribute("aria-label") === table).flatMap(node => [...node.querySelectorAll("tbody tr")])
  .map(line => [...line.querySelectorAll("th, td")].map(cell => cell.textContent));
const comparedValues = (radio: Element) => [...document.getElementById(radio.getAttribute("aria-describedby") ?? "")?.children ?? []]
  .map(field => [...field.children].map(part => part.textContent?.trim()));
const offered = () => [...card()?.querySelectorAll('[role="radio"]') ?? []]
  .map(radio => [radio.getAttribute("aria-label"), ...comparedValues(radio)]);
const details = (label: string) => [...card()?.querySelectorAll('[role="group"]') ?? []].filter(node => node.getAttribute("aria-label") === label)
  .flatMap(node => [...node.querySelectorAll("dt")]).map(term => [term.textContent, term.nextElementSibling?.textContent]);
const chosen = () => [...card()?.querySelectorAll('[role="radio"][aria-checked="true"]') ?? []].map(radio => radio.getAttribute("aria-label"));
const shownRun = () => new URLSearchParams(window.location.search).get("run");
const confirmButton = () => buttonsIn(card() ?? document).find(button => button.textContent === "Confirm");
const reviewCounts = () => [...document.querySelectorAll<HTMLButtonElement>('section[aria-label="Queue"] button[data-queue-review]')];
type Relay = Awaited<ReturnType<typeof world.open>>;

async function pressReviewCount(relay: Relay, runId: string) {
  const { title } = await relay.queueRow(runId);
  const name = `2 need review, open ${title}`;
  const count = await relay.waitFor(() => reviewCounts().find(button => button.getAttribute("aria-label") === name), `the Queue review count "${name}"`);
  assert.equal(count.textContent, "2 need review");
  assert.equal(reviewCounts().length, 1, "hires started together share one count");
  await act(async () => { count.click(); });
  await relay.waitFor(() => shownRun() === runId ? true : undefined, `${title} to open from the Queue review count`);
}

async function showsNextHireUnanswered(relay: Relay, runId: string) {
  await relay.waitFor(() => card()?.textContent?.includes("Nest Hire") === true ? true : undefined, "the next hire's own rows");
  assert.deepEqual(chosen(), [], "the last hire's pick does not carry over");
  assert.equal(confirmButton()?.disabled, true);
  assert.deepEqual(relay.stored.gateAnswers(runId), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}

it("compares one hire's two roster rows, stores the exact row picked and moves to the next hire in the group", async () => {
  const relay = await world.open();
  const roster = (name: string, rows: typeof ROSTER_A) => relay.importSpreadsheet({ name, sheet: "People", fields: ONBOARDING_ROSTER_FIELDS, rows });
  const [first, second] = [await roster("Roster A", ROSTER_A), await roster("Roster B", ROSTER_B)];
  const submissions = [JOURNEY_HIRE_EMAIL, NEXT_EMAIL].map(email => ({ email, mode: "new-hire", configuredJobEndDate: "06/30/2027" }));
  const [runId, nextRunId] = await relay.startBatch("onboarding", submissions, {
    workbookReferences: [1, 2].flatMap(entry => [first, second].map(source => ({ ...source, entry }))),
  });
  await relay.waitingOnAnswer(runId);
  await relay.waitingOnAnswer(nextRunId);
  await relay.groupBatch(relay.stored.batch(runId));
  await relay.show(runId);

  await relay.waitFor(() => card()?.querySelector('[role="radio"]:enabled'), "the row question to accept an answer");
  assert.deepEqual(offered(), [
    [FIRST, ["Legal name", "Fixture Marie Hire", "(differs)"]], [SECOND, ["Legal name", "Fixture Maria Hire", "(differs)"]], ["Enter row number"],
  ]);
  assert.deepEqual(chosen(), []);
  assert.equal(confirmButton()?.disabled, true);

  await relay.pick(card, SECOND);
  await relay.press(card, new RegExp(`^Details for ${FIRST}$`, "u"));
  assert.deepEqual(details(FIRST).slice(0, 2), [["Email", JOURNEY_HIRE_EMAIL], ["Legal name", "Fixture Marie Hire"]]);
  assert.deepEqual(chosen(), [SECOND], "reading the other row keeps the pick");

  await relay.press(runHeader, /^View data$/u);
  assert.deepEqual(lines("Roster rows compared", runData()), [
    ["Row", FIRST, SECOND],
    ["Legal name", "Fixture Marie Hire (differs)", "Fixture Maria Hire (differs)"],
  ]);
  assert.equal(runData()?.querySelectorAll("button, input").length, 0, "answers and full rows stay in Logs");
  await relay.press(runHeader, /^View logs$/u);
  assert.equal(runData() === null, true);
  assert.deepEqual(chosen(), [SECOND], "looking at Data keeps the pick");
  assert.equal(details(FIRST).length > 0, true, "the opened row stays open");
  assert.deepEqual(relay.stored.gateAnswers(runId), [], "nothing is stored before the operator confirms");
  await relay.press(card, /^Confirm$/u);

  await relay.waitFor(reviewCard, "the hire review that follows the roster row");
  const [answer, ...later] = relay.stored.gateAnswers(runId);
  assert.deepEqual(later, []);
  assert.equal(answer.gateId, "roster-choice");
  const { binding, references } = OnboardingRosterChoiceSchema.parse(answer.answer).row;
  assert.deepEqual([binding.workbookId, binding.workbookVersion, binding.sheetId, binding.rowId, binding.rowKey.email, references.legalName],
    [second.libraryId, second.expectedVersion, second.sheetId, "row-8", JOURNEY_HIRE_EMAIL, "Fixture Maria Hire"]);

  await pressReviewCount(relay, nextRunId);
  await showsNextHireUnanswered(relay, nextRunId);
  await pressReviewCount(relay, runId);
  await relay.waitFor(reviewCard, "the first hire's review to open again");

  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true })); });
  await relay.waitFor(() => shownRun() === nextRunId ? true : undefined, "the next hire in the group");
  await showsNextHireUnanswered(relay, nextRunId);
  assert.deepEqual(relay.stored.gateAnswers(runId), [answer], "moving between hires stores no other answer");
  assert.deepEqual(await relay.spreadsheetRows(first.libraryId), ROSTER_A);
  assert.deepEqual(await relay.spreadsheetRows(second.libraryId), ROSTER_B);
}, 180_000);
