import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { columnLabel, headerReasonSentence, lockReason } from "../../../../src/dashboard/surfaces/intake/intake-model.js";
import { rejectRawText } from "../../../../src/dashboard/surfaces/intake/intake-review-model.js";
import {
  FIXTURE_INTAKE_MANIFEST,
  FIXTURE_INTAKE_MAPPING,
  FIXTURE_INTAKE_VALIDATED,
} from "../../../support/fixtures/dashboard/fixture-intake.js";

describe("Intake stage text", () => {
  it("explains why a picker is locked with terminal states taking priority", () => {
    assert.equal(lockReason(FIXTURE_INTAKE_MAPPING, false), undefined);
    assert.equal(lockReason(FIXTURE_INTAKE_MAPPING, true), "Waiting for the last change to finish.");
    assert.equal(lockReason(FIXTURE_INTAKE_MANIFEST, true), "This file already became runs.");
    assert.equal(lockReason({ ...FIXTURE_INTAKE_MAPPING, state: "discarded" }, true), "This session was discarded.");
  });

  it("explains why the header row is settled or still needs a choice", () => {
    assert.equal(headerReasonSentence("preselected", 1), "Chosen by ranking, and changeable — every column below is read relative to it.");
    assert.equal(headerReasonSentence("no-confident-candidate", 0), "You chose this row; every column below is read relative to it.");
    assert.equal(headerReasonSentence("no-rows", null), "This sheet has no non-empty row to read headers from.");
    assert.equal(headerReasonSentence("ambiguous-candidates", null), "Two rows rank the same, so nothing was chosen for you — pick the header row.");
    assert.equal(headerReasonSentence("no-confident-candidate", null), "No row was confidently a header, so nothing was chosen for you — pick one.");
  });

  it("names columns using the header, a duplicate ordinal, or the blank placeholder", () => {
    const [eid, name] = FIXTURE_INTAKE_MAPPING.columns;
    assert.ok(eid !== undefined && name !== undefined);
    assert.equal(columnLabel(eid), "UCPath ID");
    assert.equal(columnLabel(name), "Employee Name");
    assert.equal(columnLabel({ ...eid, occurrence: 2 }), "UCPath ID (#2)");
    assert.equal(columnLabel({ ...name, header: "  " }), "(blank header)");
  });

  it("describes allowed, empty, structured, withheld, and transformed rejected cells", () => {
    const { validation } = FIXTURE_INTAKE_VALIDATED;
    assert.equal(validation.state, "validated");
    const cell = validation.rejected.find((reject) => reject.kind === "cell-coercion");
    assert.ok(cell !== undefined);
    const { classification } = cell.raw;
    assert.equal(rejectRawText(cell), "raw: 10-4567");
    assert.equal(rejectRawText({ ...cell, raw: { state: "allowed", classification, transform: "allow", value: "" } }), "raw: (empty)");
    assert.equal(rejectRawText({ ...cell, raw: { state: "allowed", classification, transform: "allow", value: { a: 1 } } }), "raw: (a structured value)");
    assert.equal(rejectRawText({ ...cell, raw: { state: "redacted", classification, transform: "drop" } }), `raw: withheld (${classification})`);
    assert.equal(rejectRawText({ ...cell, raw: { state: "transformed", classification, transform: "last4", value: "4567" } }), "raw: 4567 (last4)");
  });

  it("omits the raw-cell text for a rejection without a source cell", () => {
    const { validation } = FIXTURE_INTAKE_VALIDATED;
    assert.equal(validation.state, "validated");
    const duplicate = validation.rejected.find((reject) => reject.kind === "duplicate-identity");
    assert.ok(duplicate !== undefined);
    assert.equal(rejectRawText(duplicate), undefined);
  });
});
