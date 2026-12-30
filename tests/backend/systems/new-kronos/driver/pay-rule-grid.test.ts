import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { displayedEmployeeId, readGridRows } from "../../../../../src/backend/systems/new-kronos/driver/pay-rule-grid.js";

const grid = { settled: true, count: "2", headings: ["", "", "Pay Rule", "Effective Date"], rows: [
  { id: "row0payRuleGrid", cells: ["", "", "SX-8-CT-30", "7/1/2025"] },
  { id: "row1payRuleGrid", insertion: true, cells: ["", "", "", ""] },
] };

describe("New Kronos People editor", () => {
  it("reads only the editor identity and refuses conflicting headers", () => {
    assert.equal(displayedEmployeeId("Example 10000001", "Example (10000001)"), "10000001");
    assert.throws(() => displayedEmployeeId("Example 10000001", "Example 10000002"));
    assert.throws(() => displayedEmployeeId("Example 100000011", "Example"));
    assert.throws(() => displayedEmployeeId(null, "Example"));
  });

  it("reads complete dated rows and distinguishes the empty insertion row", () => {
    assert.deepEqual(readGridRows(grid), [{ code: "SX-8-CT-30", effectiveDate: "2025-07-01" }]);
    assert.deepEqual(readGridRows({ ...grid, rows: [grid.rows[0], { id: "row1payRuleGrid", cells: ["", "", "SX-8-OT-30", "07/01/2026"] }] }),
      [{ code: "SX-8-CT-30", effectiveDate: "2025-07-01" }, { code: "SX-8-OT-30", effectiveDate: "2026-07-01" }]);
  });

  it.each([
    { settled: false }, { rows: [grid.rows[0], { id: "row1payRuleGrid", cells: ["", "", "", ""] }] },
    { count: "1", rows: [grid.rows[0]] },
    { count: null }, { count: "3" }, { count: "0" },
    { headings: ["", "", "Pay Rule", "Pay Rule"] },
    { headings: ["", "", "Effective Date", "Pay Rule"] },
    { rows: [grid.rows[0], grid.rows[0]] },
    { rows: [grid.rows[0], { id: "row1payRuleGrid", cells: ["", "", "", "07/01/2026"] }] },
    { rows: [grid.rows[0], { id: "row1payRuleGrid", cells: ["", "", "SX-8-OT-30", "02/29/2026"] }] },
  ])("refuses an unproved or incomplete grid %o", override => {
    assert.throws(() => readGridRows({ ...grid, ...override }));
  });
});
