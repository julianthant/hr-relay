import { expect, it } from "vitest";
import { sctComment, selectSctPayroll, validateSctGroups, sctUsDate } from "../../../src/rules/salary-cost-transfer/selection.js";

import { row } from "../../support/fixtures/salary-cost-transfer/payroll.js";
it("salary-cost-transfer/payroll — selects every eligible exact-position row and rejects cross-position selection", () => {
  expect(selectSctPayroll([row, { ...row, rowId: "member-other", positionNumber: "87654321" }],
    { positionNumber: row.positionNumber, fromDate: "09/13/2026", thruDate: "11/24/2026" })).toEqual([row]);
  expect(() => selectSctPayroll([{ ...row, selected: true }, { ...row, rowId: "member-other", positionNumber: "87654321", selected: true }],
    { positionNumber: row.positionNumber, fromDate: "09/13/2026", thruDate: "11/24/2026" }, true)).toThrow(/SCT_SELECTION_INVALID/u);
});
it.each(["09/01/2026", "12/01/2026", "02/30/2026"])("refuses payroll date %s outside the exact range", payEndDate => {
  expect(() => selectSctPayroll([{ ...row, payEndDate }],
    { positionNumber: row.positionNumber, fromDate: "09/13/2026", thruDate: "11/24/2026" })).toThrow();
});
it("salary-cost-transfer/periods — preserves all required groups and exact dates", () => {
  const groups = [{ groupId: "group-0", members: [{ rowId: "member-earned", payEndDate: "09/26/2026" }] }];
  expect(validateSctGroups(groups, [row])).toEqual(groups);
  expect(() => validateSctGroups([{ groupId: "group-0", members: [{ rowId: "member-earned", payEndDate: "10/10/2026" }] }], [row])).toThrow(/SCT_PERIODS_INVALID/u);
});
it("builds the pinned sorted distinct PPE comment without exceeding its field", () => {
  expect(sctComment([["11/07/2026", "09/26/2026"], ["10/10/2026", "10/10/2026"]])).toEqual({ dates: ["09/26/2026", "10/10/2026", "11/07/2026"],
    comment: "Retroactively charging Work Study for PPE 09/26/2026, 10/10/2026, 11/07/2026." });
  expect(() => sctComment([[]])).toThrow();
  expect(() => sctComment([["02/30/2026"]])).toThrow();
  expect(sctUsDate("2026-09-13")).toBe("09/13/2026");
});

it.each([["member-earned"], ["member-earned", "member-earned"], ["member-earned", "member-other", "member-retro"], ["member-earned", "member-retro"]])(
  "refuses changed membership with identical dates for rows %#", (...rowIds) => {
  const selected = [row, { ...row, rowId: "member-other" }];
  const members = rowIds.map(rowId => ({ rowId, payEndDate: row.payEndDate }));
  expect(() => validateSctGroups([{ groupId: "A", members }], selected)).toThrow(/SCT_PERIODS_INVALID/u);
});
