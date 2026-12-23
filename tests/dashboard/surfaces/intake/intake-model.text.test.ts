import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { INTAKE_STATUS_COPY, columnLabel, headerMissingText, intakeProblemView, lockReason, rejectRawText } from "../../../../src/dashboard/surfaces/intake/intake-model.js";
import {
  FIXTURE_INTAKE_MANIFEST,
  FIXTURE_INTAKE_MAPPING,
  FIXTURE_INTAKE_VALIDATED,
} from "../../../support/fixtures/dashboard/fixture-intake.js";
import { WORD_LIMITS } from "../../../support/helpers/dashboard/smoke/state-rule-limits.js";

describe("Intake stage text", () => {
  it.each([
    { kind: "lost-reply", message: "" },
    { kind: "unverified", message: "" },
    { kind: "unverified", message: "", checkBlocked: true },
  ] as const)("keeps the unknown result short and asks to check before repeating: %o", problem => {
    const { title, body, action } = intakeProblemView(problem);
    assert.equal(action, "check");
    assert.match(`${title} ${body}`, /May or may not be saved|Result still unknown/u);
    assert.match(body, /Check .*before repeating/u);
    assert.ok(`${title} ${body} ${INTAKE_STATUS_COPY.check}`.split(/\s+/u).length <= WORD_LIMITS.error.limit);
  });

  it("explains why a picker is locked with terminal states taking priority", () => {
    assert.equal(lockReason(FIXTURE_INTAKE_MAPPING, false), undefined);
    assert.equal(lockReason(FIXTURE_INTAKE_MAPPING, true), "Waiting for the last change to finish.");
    assert.equal(lockReason(FIXTURE_INTAKE_MANIFEST, true), "This file already became runs.");
    assert.equal(lockReason({ ...FIXTURE_INTAKE_MAPPING, state: "discarded" }, true), "This session was discarded.");
  });

  it("says what is missing while no header row is settled", () => {
    assert.equal(headerMissingText("no-rows"), "This sheet has no filled rows");
    assert.equal(headerMissingText("ambiguous-candidates"), "Choose the header row");
    assert.equal(headerMissingText("no-confident-candidate"), "Choose the header row");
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
    assert.equal(rejectRawText(cell), "10-4567");
    assert.equal(rejectRawText({ ...cell, raw: { state: "allowed", classification, transform: "allow", value: "" } }), "Empty");
    assert.equal(rejectRawText({ ...cell, raw: { state: "allowed", classification, transform: "allow", value: { a: 1 } } }), "A value with several parts");
    assert.equal(rejectRawText({ ...cell, raw: { state: "redacted", classification, transform: "drop" } }), `Hidden (${classification})`);
    assert.equal(rejectRawText({ ...cell, raw: { state: "transformed", classification, transform: "last4", value: "4567" } }), "4567 (last4)");
  });

  it("omits the raw-cell text for a rejection without a source cell", () => {
    const { validation } = FIXTURE_INTAKE_VALIDATED;
    assert.equal(validation.state, "validated");
    const duplicate = validation.rejected.find((reject) => reject.kind === "duplicate-identity");
    assert.ok(duplicate !== undefined);
    assert.equal(rejectRawText(duplicate), undefined);
  });
});
