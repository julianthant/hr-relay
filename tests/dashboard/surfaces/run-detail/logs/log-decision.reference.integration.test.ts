// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { readRunLogs } from "../../../../../src/dashboard/state/run-log-adapter.js";
import { REFERENCE_CHECK_ID } from "../../../../../src/models/processing/workbooks/reference-fields.js";
import { buttonsIn, createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { COMPOSITION_DOCUMENT, COMPOSITION_EID } from "../../../../support/helpers/separations-composition-data.js";
import { KRONOS_DONE_BY_HAND } from "../../../../support/helpers/separations-session-drivers.js";

const TITLE = "Legal name differs from the spreadsheet";
const SHEET_NAME = "Zebedee Quillfeather";
const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

const nameCard = () => document.querySelector<HTMLFormElement>(`form[aria-label="${TITLE}"]`);

it("shows both names when the spreadsheet disagrees and files nothing until the operator continues", async () => {
  const relay = await world.open();
  const roster = await relay.importSpreadsheet({ name: "Separations roster", sheet: "People", fields: ["fullName", "eid"], rows: [[SHEET_NAME, COMPOSITION_EID]] });
  const runId = await relay.start(separationsDescriptor.id, { documentNumber: COMPOSITION_DOCUMENT }, {
    workbookReferences: [{ ...roster, typeId: REFERENCE_CHECK_ID }], stepOmissions: [KRONOS_DONE_BY_HAND],
    selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => key !== KRONOS_DONE_BY_HAND.step),
  });
  await relay.waitingOnAnswer(runId);
  await relay.show(runId);
  await relay.waitFor(() => buttonsIn(nameCard() ?? document.createDocumentFragment())
    .find(button => button.textContent === "Continue anyway" && !button.disabled), "the name question to accept an answer");
  assert.match(nameCard()?.textContent ?? "", new RegExp(`Separations roster › People, row 2FieldRunSpreadsheetLegal name.+${SHEET_NAME} \\(differs\\)Continue anywayCancel run`, "u"));
  assert.deepEqual(relay.stored.gateAnswers(runId), []);
  assert.equal(relay.stored.writeIntents(), 0);

  await relay.press(nameCard, /^Continue anyway$/u);
  await relay.ends(runId, "done");
  assert.deepEqual(relay.stored.gateAnswers(runId), [{ gateId: "reference-field-review-document", answer: { decision: "continue" } }]);
  assert.deepEqual(relay.stored.writes().map(write => write.status), ["committed", "committed", "committed"]);
}, 180_000);

const dateCard = () => document.querySelector<HTMLFormElement>('form[aria-label="Preview with the hire date?"]');
const study = { emplId: "10000001", effectiveDate: "08/01/2026" };

it("shows both Work-Study dates again after reopening, cancels and previews a fresh request without saving", async () => {
  const relay = await world.open();
  const start = () => relay.start("work-study", study, { dryRun: true });
  const first = await start();
  await relay.waitingOnAnswer(first);
  await relay.show(first);
  const card = await relay.waitFor(dateCard, "the hire date decision");
  assert.match(card.textContent ?? "", /PayPath refused 08\/01\/2026 · Hire date 08\/03\/2026/u);
  await relay.show(first);
  await relay.press(dateCard, /^Cancel run$/u);
  await relay.ends(first, "cancelled");
  assert.deepEqual(relay.stored.gateAnswers(first), []);
  const next = await start();
  await relay.waitingOnAnswer(next);
  await relay.show(next);
  await relay.press(dateCard, /^Use verified hire date$/u);
  await relay.ends(next, "done");
  const row = await relay.queueRow(next);
  const { logs } = await readRunLogs(relay.client, { row, workflowLabel: "Work-Study" }, new AbortController().signal);
  assert.ok(logs.rows?.some(entry => entry.kind === "observed"));
  const receipt = await relay.client.runSection(next, "receipt");
  assert.ok(receipt.section === "receipt" && receipt.payload.state === "available");
  assert.doesNotMatch(JSON.stringify([logs, receipt.payload]), /08\/03\/2026|Updated pool id/u);
  assert.deepEqual(relay.stored.gateAnswers(next).map(row => row.gateId), ["review-work-study-date"]);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

it("shows the missing Work-Study punch and records no save attempt", async () => {
  const relay = await world.open();
  relay.breakUcpath();
  const run = await relay.start("work-study", { ...study, effectiveDate: "08/03/2026" }, { dryRun: true });
  await relay.ends(run, "failed");
  await relay.show(run);
  const card = await relay.waitFor(() => document.querySelector('[data-decision-state="failed"] form'), "the missing punch");
  assert.match(card.textContent ?? "", /In punch/u);
  assert.deepEqual(relay.stored.failures().map(row => row.code), ["WORK_STUDY_CLOCK_IN"]);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);
