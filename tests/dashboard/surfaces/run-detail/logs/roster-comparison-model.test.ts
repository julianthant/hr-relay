import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { rosterComparison } from "../../../../../src/dashboard/surfaces/run-detail/logs/roster-comparison-model.js";
import { PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { ROSTER_A, ROSTER_B, servedRosterConflict } from "../../../../support/fixtures/dashboard/roster-conflict-choice.js";
import { onboardingRosterChoice, workbookReferenceChoice } from "../../../../support/fixtures/workbook-reference-choice.js";

const { choice, resolution } = onboardingRosterChoice();
const SHARED_B = { ...ROSTER_B, rowNumber: 12, label: '"Roster B" · People · Row 12' };
const UNNUMBERED_A = { ...ROSTER_A, rowNumber: undefined, label: '"Roster A" · People' };
const UNNUMBERED_B = { ...ROSTER_B, rowNumber: undefined, label: '"Roster B" · People' };
const WITHOUT_OWN_NUMBERS: readonly (readonly [string, readonly (typeof ROSTER_A)[]])[] = [
  ["two rows share a number", [ROSTER_A, SHARED_B]],
  ["two of three rows share a number", [ROSTER_A, SHARED_B, { ...ROSTER_B, rowId: "other" }]],
  ["one row has no number", [ROSTER_A, UNNUMBERED_B]],
  ["no row has a number", [UNNUMBERED_A, UNNUMBERED_B]],
];

describe("the roster rows an Onboarding run compares", () => {
  it("shows the gallery the same decision the backend serves", () => {
    assert.deepEqual(servedRosterConflict(), onboardingRosterChoice());
  });

  it.each(WITHOUT_OWN_NUMBERS)("shows the gallery the same decision the backend serves when %s", (_case, rows) => {
    assert.deepEqual(servedRosterConflict(rows), onboardingRosterChoice(rows));
  });

  it("keeps each source's served row ID and marks only the values that differ", () => {
    const comparison = rosterComparison(choice);
    assert.ok(comparison);
    assert.deepEqual(comparison.sources, [
      { id: `${ROSTER_A.digest}/people/person`, label: '"Roster A" · People · Row 12', cellLabel: "Row 12" },
      { id: `${ROSTER_B.digest}/people/person`, label: '"Roster B" · People · Row 8', cellLabel: "Row 8" },
    ]);
    assert.deepEqual(comparison.fields.map(({ label, values, differs }) => [label, values, differs]), [
      ["Email", ["sample.hire@example.test", "sample.hire@example.test"], false],
      ["Legal name", ["Sample hire, first spelling", "Sample hire, second spelling"], true],
      ["Lived name", ["Sample lived name", "Sample lived name"], false],
      ["Employee ID", ["", ""], false],
      ["Transaction Number", ["", ""], false],
    ]);
  });

  it("labels the values by served row number, not by the workbook's name or the row's position", () => {
    const named = { ...ROSTER_B, label: '"Row 99" · People · Row 8' };
    const comparison = rosterComparison(onboardingRosterChoice([named, ROSTER_A]).choice);
    assert.deepEqual(comparison?.sources.map(({ label, cellLabel }) => [label, cellLabel]), [[named.label, "Row 8"], [ROSTER_A.label, "Row 12"]]);
  });

  it.each(WITHOUT_OWN_NUMBERS)("labels every value with its full source name when %s", (_case, rows) => {
    const sources = rosterComparison(onboardingRosterChoice(rows).choice)?.sources;
    assert.deepEqual(sources?.map(({ cellLabel }) => cellLabel), rows.map(({ label }) => label));
  });

  it("joins by identity when the candidates and the served rows arrive in different orders", () => {
    const reordered = rosterComparison({ ...choice, resolution: { ...resolution, candidates: resolution.candidates.toReversed() } });
    assert.deepEqual(reordered?.sources, rosterComparison(choice)?.sources);
    assert.deepEqual(reordered?.fields, rosterComparison(choice)?.fields);
  });

  it("says an Employee ID or transaction is filled and differs without showing it", () => {
    const filled = onboardingRosterChoice([{ ...ROSTER_A, eid: "10800001", transactionNumber: "T009000001" }, { ...ROSTER_B, eid: "10800002" }]);
    const comparison = rosterComparison(filled.choice);
    assert.deepEqual(comparison?.fields.slice(3).map(({ values, differs }) => [values, differs]), [[["Filled", "Filled"], true], [["Filled", ""], true]]);
    assert.doesNotMatch(JSON.stringify(comparison?.fields), /10800001|10800002|T009000001/u);
  });

  it("tells sources with the same name and row number apart by position and keeps every candidate", () => {
    const same = { label: "Roster · People · Row 12", rowNumber: 12 };
    const comparison = rosterComparison(onboardingRosterChoice([{ ...ROSTER_A, ...same }, { ...ROSTER_B, ...same }, { ...ROSTER_B, rowId: "other" }]).choice);
    const names = ["Roster · People · Row 12 · Choice 1", "Roster · People · Row 12 · Choice 2", ROSTER_B.label];
    assert.deepEqual(comparison?.sources.map(({ label }) => label), names);
    assert.deepEqual(comparison?.sources.map(({ cellLabel }) => cellLabel), names);
    assert.equal(new Set(comparison?.sources.map(({ id }) => id)).size, 3);
  });

  it("changes its revision when the run or a source moves on", () => {
    const [first, second] = resolution.candidates;
    const moved = [
      { ...resolution, target: { ...resolution.target, expectedVersion: PositiveIntSchema.parse(5) } },
      { ...resolution, candidates: [first, { ...second, workbookVersion: PositiveIntSchema.parse(8) }] },
    ].map(next => rosterComparison({ ...choice, resolution: next })?.revision);
    assert.equal(new Set([rosterComparison(choice)?.revision, ...moved]).size, 3);
  });
});

describe("choices that keep the pick table", () => {
  const [first, second] = resolution.candidates;
  it.each([
    ["another workflow's roster", workbookReferenceChoice().choice],
    ["one candidate", onboardingRosterChoice([ROSTER_A]).choice],
    ["a candidate the table does not hold", { ...choice, resolution: { ...resolution, candidates: [first, { ...second, rowId: "foreign" }] } }],
    ["a table row no candidate names", { ...choice, resolution: { ...resolution, candidates: [first] } }],
    ["no served decision", { ...choice, resolution: { ...resolution, decision: undefined } }],
    ["an unavailable choice", { ...choice, resolution: { state: "unavailable" as const, code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE" as const, candidates: [] as [] } }],
  ])("offers no comparison for %s", (_case, other) => {
    assert.equal(rosterComparison(other), undefined);
  });
});
