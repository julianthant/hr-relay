import { describe, expect, it, vi } from "vitest";
import * as digest from "../../../src/rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { bindProcessEidRoster } from "../../../src/rules/process-eid/roster.js";
import { processEidReference } from "../../support/fixtures/process-eid.js";
describe("Process EID captured roster rows", () => {
  it("retains stable row identity and detects transactions repeated on assigned rows", () => {
    const result = bindProcessEidRoster([processEidReference({ duplicate: true })]);
    expect(result.rows[0]).toMatchObject({ rowId: "fixture-row", sheetId: "fixture-sheet", sourceOrder: 1, conflictRows: [2], legalName: "Jordan Legalname" });
    expect(result.skipped[0]).toMatchObject({ rowId: "assigned-row", reason: "assigned-id" });
  });
  it("bounds duplicate evidence while retaining the independent transaction", () => {
    const { rows } = bindProcessEidRoster([processEidReference({ repeated: 6248 })]);
    expect(rows).toHaveLength(6249);
    expect(rows[0].conflictRows).toEqual([]);
    expect(rows.slice(1).every(row => row.conflictRows.length === 1 && row.conflictRows[0] === (row.sourceOrder === 2 ? 3 : 2))).toBe(true);
  });
  it("hashes the complete source once for eligible and skipped rows", () => {
    const source = processEidReference({ duplicate: true });
    const expected = digest.sha256Hex(canonicalJsonStringify(source));
    const hash = vi.spyOn(digest, "sha256Hex");
    try {
      const result = bindProcessEidRoster([source]);
      expect(hash).toHaveBeenCalledTimes(1);
      expect(result.rows[0].sourceDigest).toBe(expected);
      expect(result.skipped[0].sourceDigest).toBe(expected);
    } finally { hash.mockRestore(); }
  });
  it("admits 6249 data rows and refuses 6250 including skipped rows and the header", () => {
    const roster = bindProcessEidRoster([processEidReference({ skipped: 6248 })]);
    expect(roster.skipped).toHaveLength(6248);
    expect(roster.rows).toHaveLength(1);
    expect(() => bindProcessEidRoster([processEidReference({ skipped: 6249 })])).toThrow(/results workbook/u);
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

it("keeps an eligible row when the preceding transaction has no name", () => {
  const roster = bindProcessEidRoster([processEidReference({ legal: false, livedName: "", repeated: 1 })]);
  expect(roster.skipped).toMatchObject([{ sourceOrder: 1, reason: "missing-name" }]);
  expect(roster.rows).toMatchObject([{ sourceOrder: 2, transactionNumber: "T009000002" }]);
});
