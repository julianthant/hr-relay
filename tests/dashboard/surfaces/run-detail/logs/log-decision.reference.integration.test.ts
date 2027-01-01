// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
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
  relay.ucpath.startWithNoTransactions();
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
  assert.deepEqual(relay.stored.writes().map(write => write.status), ["observed-present", "committed", "committed"]);
}, 180_000);
