import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { IntakePlanManifestSchema, RowRejectSchema } from "../../../src/models/intake/manifest.js";
import { buildIntakeManifest } from "../../support/fixtures/intake-manifest.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";

const AT = "2026-08-05T18:00:00.000Z";
const SOURCE = {
  artifactId: "aaaaaaaa-0000-4000-8000-000000000001",
  sha256: sha256Hex("synthetic intake source"),
  originalName: "synthetic-intake.csv",
};
const PLAN_FINGERPRINTS = {
  mappingSnapshotHash: sha256Hex("mapping snapshot"),
  intakeProjectionFingerprint: sha256Hex("intake projection"),
  workflowContractFingerprint: sha256Hex("workflow contract"),
  canonicalInputSchemaHash: sha256Hex("canonical input schema"),
};
const FIRST_ITEM = "20000000-0000-5000-8000-000000000001";
const SECOND_ITEM = "20000000-0000-5000-8000-000000000002";
const THIRD_ITEM = "20000000-0000-5000-8000-000000000003";
const REJECT_ID = "30000000-0000-5000-8000-000000000001";
const OTHER_REJECT_ID = "30000000-0000-5000-8000-000000000002";
const COLUMN = { sourceColumnId: "department-column", header: "Department" };
const ORIGINAL_CELL = { state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "?" } as const;
const SCHEMA_ISSUES = [{ path: ["department"], code: "custom", message: "Unknown department" }];

type ManifestRows = Pick<
  Parameters<typeof buildIntakeManifest>[0],
  "valid" | "currentRejects" | "rejectionHistory" | "corrections" | "exclusions"
>;

function buildManifest(sourceRows: number, rows: Partial<ManifestRows> = {}) {
  return buildIntakeManifest({
    manifestId: "aaaaaaaa-0000-4000-8000-000000000002",
    workflow: "work-study",
    source: SOURCE,
    mappingFingerprint: sha256Hex("column headers"),
    ...PLAN_FINGERPRINTS,
    createdAt: AT,
    sourceRows,
    valid: [],
    currentRejects: new Map(),
    rejectionHistory: [],
    corrections: [],
    exclusions: [],
    ...rows,
  });
}

function validRow(sourceRow: number, itemId: string, department: string) {
  return { sourceRow, itemId, inputHash: sha256Hex(department), parsedInput: { department } };
}

function unmappedReject(sourceRow: number, rejectId: string) {
  return RowRejectSchema.parse({
    rejectId,
    sourceRow,
    kind: "unmapped-required",
    code: "unmapped-required",
    field: "department",
    reason: "Department has no confirmed assignment",
  });
}

describe("ref data-intake-and-edit-data §5 manifest invariants", () => {
  const prior = unmappedReject(2, REJECT_ID);
  const manifest = buildManifest(2, {
    valid: [validRow(1, FIRST_ITEM, "Receiving")], currentRejects: new Map([[2, [prior.rejectId]]]), rejectionHistory: [prior],
  });

  it("refuses a manifest whose totals disagree with its own dispositions", () => {
    assert.throws(
      () => IntakePlanManifestSchema.parse({ ...manifest, totals: { ...manifest.totals, valid: 2 } }),
      /totals.valid 2 disagrees with 1 valid dispositions/,
    );
  });

  it("refuses a manifest that leaves a source row with no disposition", () => {
    assert.throws(
      () => IntakePlanManifestSchema.parse({
        ...manifest,
        sourceRowDispositions: manifest.sourceRowDispositions.slice(0, 1),
      }),
      /source row 2 has no disposition/,
    );
  });

  it("refuses a valid row that still carries a current rejection", () => {
    assert.throws(
      () => IntakePlanManifestSchema.parse({
        ...manifest,
        sourceRowDispositions: manifest.sourceRowDispositions.map((row) =>
          row.sourceRow === 1 ? { ...row, currentRejectIds: [prior.rejectId] } : row),
      }),
      /source row 1 is valid but still carries a current rejection/,
    );
  });

  it("binds current rejections to their source rows while preserving earlier history", () => {
    const first = unmappedReject(3, OTHER_REJECT_ID);
    const second = unmappedReject(4, "30000000-0000-5000-8000-000000000003");
    const rejectionHistory = [prior, first, second];
    const manifest = buildManifest(4, {
      valid: [validRow(1, FIRST_ITEM, "Receiving"), validRow(2, SECOND_ITEM, "Dispatch")],
      currentRejects: new Map([[3, [first.rejectId]], [4, [second.rejectId]]]), rejectionHistory,
    });
    assert.deepEqual(manifest.rejectedRows, rejectionHistory);
    const swapped = IntakePlanManifestSchema.safeParse({
      ...manifest,
      sourceRowDispositions: manifest.sourceRowDispositions.map((row) => {
        if (row.sourceRow === first.sourceRow) return { ...row, currentRejectIds: [second.rejectId] };
        if (row.sourceRow === second.sourceRow) return { ...row, currentRejectIds: [first.rejectId] };
        return row;
      }),
    });
    assert.equal(swapped.success, false);
    assert.match(swapped.error.message, /source row 3 cites rejection .*, which belongs to source row 4/u);
    assert.match(swapped.error.message, /source row 4 cites rejection .*, which belongs to source row 3/u);
  });

  it("retains accepted inputs, correction history, and confirmed exclusions", () => {
    const accepted = validRow(1, FIRST_ITEM, "Receiving");
    const corrected = validRow(2, SECOND_ITEM, "Dispatch");
    const excluded = validRow(3, THIRD_ITEM, "Inventory");
    const historicalReject = unmappedReject(2, REJECT_ID);
    const correction = {
      sourceRow: 2, field: "department", original: ORIGINAL_CELL, correctedValue: "Dispatch", correctedAt: AT,
    };
    const exclusion = { sourceRow: 3, reason: "Outside the intake scope", operatorConfirmedAt: AT };

    const manifest = buildManifest(3, {
      valid: [accepted, corrected, excluded],
      rejectionHistory: [historicalReject],
      corrections: [correction],
      exclusions: [exclusion],
    });

    assert.deepEqual(manifest.source, SOURCE);
    assert.deepEqual(manifest.validRows, [accepted, corrected]);
    assert.deepEqual(manifest.sourceRowDispositions, [
      { sourceRow: 1, disposition: "valid", itemId: FIRST_ITEM, currentRejectIds: [] },
      { sourceRow: 2, disposition: "valid", itemId: SECOND_ITEM, currentRejectIds: [] },
      { sourceRow: 3, disposition: "excluded", currentRejectIds: [] },
    ]);
    assert.deepEqual(manifest.totals, {
      sourceRows: 3, valid: 2, rejected: 0, rejectionEvents: 1, excluded: 1, corrected: 1,
    });
    assert.deepEqual(manifest.rejectedRows, [historicalReject]);
    assert.deepEqual(manifest.corrections, [correction]);
    assert.deepEqual(manifest.exclusions, [exclusion]);
    assert.throws(() => IntakePlanManifestSchema.parse({ ...manifest, exclusions: [] }),
      /source row 3 is excluded with no recorded operator confirmation/u);
  });

  it.each([
    { kind: "unmapped-required", field: "department" },
    { kind: "cell-coercion", field: "department", column: COLUMN, raw: ORIGINAL_CELL },
    { kind: "field-schema", field: "department", column: COLUMN, raw: ORIGINAL_CELL, issues: SCHEMA_ISSUES },
    { kind: "workflow-schema", path: ["department"], issues: SCHEMA_ISSUES },
    { kind: "cross-field", paths: ["department", "location"], issues: SCHEMA_ISSUES },
  ] as const)("keeps a current $kind rejection out of the valid rows", (issue) => {
    const reject = RowRejectSchema.parse({
      ...issue, code: issue.kind, rejectId: REJECT_ID, sourceRow: 2, reason: "Department could not be validated",
    });
    const accepted = validRow(1, FIRST_ITEM, "Receiving");
    const manifest = buildManifest(2, {
      valid: [accepted, validRow(2, SECOND_ITEM, "Dispatch")],
      currentRejects: new Map([[2, [REJECT_ID]]]),
      rejectionHistory: [reject],
    });

    assert.deepEqual(manifest.validRows, [accepted]);
    assert.deepEqual(manifest.sourceRowDispositions, [
      { sourceRow: 1, disposition: "valid", itemId: FIRST_ITEM, currentRejectIds: [] },
      { sourceRow: 2, disposition: "rejected", currentRejectIds: [REJECT_ID] },
    ]);
    assert.deepEqual(manifest.rejectedRows, [reject]);
    assert.deepEqual(manifest.totals, {
      sourceRows: 2, valid: 1, rejected: 1, rejectionEvents: 1, excluded: 0, corrected: 0,
    });
  });

  it("keeps both rows in a duplicate-identity rejection out of the valid rows", () => {
    const first = validRow(1, FIRST_ITEM, "Receiving");
    const second = validRow(2, FIRST_ITEM, "Dispatch");
    const rejects = [[1, REJECT_ID], [2, OTHER_REJECT_ID]].map(([sourceRow, rejectId]) => RowRejectSchema.parse({
      kind: "duplicate-identity",
      code: "duplicate-identity",
      sourceRow,
      rejectId,
      itemId: FIRST_ITEM,
      collidingSourceRows: [1, 2],
      reason: "Rows resolve to the same stable item",
    }));
    const manifest = buildManifest(2, {
      valid: [first, second],
      currentRejects: new Map([[1, [REJECT_ID]], [2, [OTHER_REJECT_ID]]]),
      rejectionHistory: rejects,
    });

    assert.deepEqual(manifest.validRows, []);
    assert.deepEqual(manifest.sourceRowDispositions, [
      { sourceRow: 1, disposition: "rejected", currentRejectIds: [REJECT_ID] },
      { sourceRow: 2, disposition: "rejected", currentRejectIds: [OTHER_REJECT_ID] },
    ]);
    assert.deepEqual(manifest.rejectedRows, rejects);
    assert.deepEqual(manifest.totals, {
      sourceRows: 2, valid: 0, rejected: 2, rejectionEvents: 2, excluded: 0, corrected: 0,
    });
  });
});
