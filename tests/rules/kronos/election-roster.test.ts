import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { encodeWorkbookReference } from "../../../src/models/processing/workbooks/read-reference.js";
import { ELECTION_FIELDS, ELECTION_ROSTER_ID } from "../../../src/models/workflows/kronos-pay-rule/election.js";
import { EidSchema, FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { readElectionRow } from "../../../src/rules/kronos/election-roster.js";

const emplId = EidSchema.parse("10000001");

function source(values: Record<string, string | number | null> = {}, fields: readonly string[] = ELECTION_FIELDS) {
  const cells = { eid: 10000001, fullName: "Synthetic", "roster.unionCode": "SX", "roster.ukgPayRule": "SX-8-CT-30",
    "roster.currentElection": "CT", "roster.july2026Election": null, "roster.july2026Updated": null, ...values };
  const reference = encodeWorkbookReference({
    request: { typeId: ELECTION_ROSTER_ID, keys: [emplId], libraryId: "elections", sheetId: "sheet", expectedVersion: 2, fields: [...fields] },
    snapshot: { libraryId: "elections", version: 2, worksheets: [{ sheetId: "sheet", name: "Represented" }],
      type: { id: ELECTION_ROSTER_ID, keyFieldId: "eid", fields: [...ELECTION_FIELDS], name: "Elections", defaultWorkbookId: null },
      rows: [{ key: emplId, state: "matched", matches: [{ sheetId: "sheet", rowId: "one",
        values: Object.fromEntries(Object.entries(cells).filter(([key]) => fields.includes(key))) }] }] },
  });
  return { referenceDigest: FingerprintSchema.parse("a".repeat(64)), reference };
}

describe("retained overtime election roster", () => {
  it("uses the matching row of the captured worksheet and preserves a mapped blank", () => {
    assert.deepEqual(readElectionRow({ emplId, sources: [source()] }), { emplId, name: "Synthetic",
      unionCode: "SX", currentPayRule: "SX-8-CT-30", election: "", alreadyUpdated: "" });
  });

  it("rejects missing, repeated, and misidentified rows", () => {
    const missing = source();
    missing.reference.snapshot.rows = [{ key: emplId, state: "missing", matches: [] }];
    assert.throws(() => readElectionRow({ emplId, sources: [missing] }));
    assert.throws(() => readElectionRow({ emplId, sources: [source(), source()] }));
    assert.throws(() => readElectionRow({ emplId, sources: [source({ eid: "10000002" })] }));
    assert.throws(() => readElectionRow({ emplId: EidSchema.parse("10000002"), sources: [source()] }));
  });

  it.each(ELECTION_FIELDS)("refuses a missing %s column before deriving an election", field => {
    const sources = [source({}, ELECTION_FIELDS.filter(key => key !== field))];
    assert.throws(() => readElectionRow({ emplId, sources }));
  });

  it("never turns a numeric or corrupt election into a default", () => {
    assert.throws(() => readElectionRow({ emplId, sources: [source({ "roster.july2026Election": 0 })] }));
  });
});
