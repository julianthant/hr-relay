import assert from "node:assert/strict";
import { it } from "vitest";
import { CARD_TEXT_LENGTH } from "../../../src/dashboard/surfaces/queue/queue-row-text.js";
import { ErrorCatalogCodeSchema, failureCodeFromTaskCode, operatorFailureSentence } from "../../../src/models/failures/error-catalog.js";
import { operatorFailureLabel } from "../../../src/models/failures/failure-labels.js";

const titles = ErrorCatalogCodeSchema.options.flatMap(code => {
  const title = operatorFailureLabel(code);
  return title === undefined ? [] : [{ code, title }];
});

it.each(titles)("fits the title of $code on one line of a Queue card", ({ title }) => {
  assert.ok(title.length <= CARD_TEXT_LENGTH, `${title} has ${String(title.length)} characters`);
  assert.doesNotMatch(title, /\.$/u);
  assert.equal(title, title.trim());
});

it("names no failure only as an unexpected page", () => {
  assert.deepEqual(titles.filter(({ title }) => title === "Unexpected page"), []);
});

it("names the unverified position and directs the operator to the selected UCPath job", () => {
  const code = failureCodeFromTaskCode("termination-position-unproven");
  assert.equal(operatorFailureLabel(code), "Job position not verified");
  assert.equal(operatorFailureSentence(code), "Check the position for the selected UCPath job.");
});
