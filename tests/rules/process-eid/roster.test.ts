import { describe, expect, it } from "vitest";
import { bindProcessEidRoster } from "../../../src/rules/process-eid/roster.js";
import { processEidReference } from "../../support/fixtures/process-eid.js";
describe("Process EID captured roster rows", () => {
  it("retains stable row identity and detects transactions repeated on assigned rows", () => {
    const result = bindProcessEidRoster([processEidReference({ duplicate: true })]);
    expect(result.rows[0]).toMatchObject({ rowId: "fixture-row", sheetId: "fixture-sheet", sourceOrder: 1, conflictRows: [2], legalName: "Jordan Legalname" });
    expect(result.skipped[0]).toMatchObject({ rowId: "assigned-row", reason: "assigned-id" });
  });
  it("accepts a roster without optional Legal Name mapping", () => {
    const result = bindProcessEidRoster([processEidReference({ legal: false })]);
    expect(result.rows[0].legalName).toBeUndefined();
  });
  it.each(["Blank", "bad-id"])("refuses unknown EID marker %s", eid => expect(() => bindProcessEidRoster([processEidReference({ eid })])).toThrow(/unrecognized EID/u));
  it("refuses missing or repeated captured source identity", () => {
    expect(() => bindProcessEidRoster([])).toThrow(/Select a roster/u);
    const source = processEidReference();
    expect(() => bindProcessEidRoster([source, source])).toThrow(/repeats a captured source/u);
  });
});
