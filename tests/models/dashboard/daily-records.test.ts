import { expect, it } from "vitest";
import { DailyRecordsExportRequestSchema, DailyRecordsQuerySchema, DailyRecordsSelectionSchema,
  DailyRecordsViewSchema } from "../../../src/models/dashboard/daily-records.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";

const dates = { from: "2026-08-03", to: "2026-08-03" };
const query = { month: "2026-08", ...dates };
const named = { key: FingerprintSchema.parse("a".repeat(64)), label: "Synthetic person" };

it("canonicalizes multiple Records filters and the default sort at every selection boundary", () => {
  const filters = { workflowIds: ["separations", "person-lookup"], outcomes: ["pending", "cancelled"], sort: "time-desc" };
  const expected = { workflowIds: ["person-lookup", "separations"], outcomes: ["cancelled", "pending"] };
  expect(DailyRecordsSelectionSchema.parse({ ...dates, ...filters })).toEqual({ ...dates, ...expected });
  expect(DailyRecordsViewSchema.parse({ ...query, ...filters })).toEqual({ ...query, ...expected });
  expect(DailyRecordsQuerySchema.parse({ ...query, ...filters })).toEqual({ ...query, ...expected });
  expect(DailyRecordsExportRequestSchema.parse({
    selection: { ...query, workflow: "person-lookup", outcomes: filters.outcomes, sort: filters.sort, selectionDigest: "a".repeat(64) },
    scope: "day", format: "csv",
  }).selection).toEqual({ ...query, workflow: "person-lookup", outcomes: expected.outcomes, selectionDigest: "a".repeat(64) });
});

it.each([
  { workflowIds: [] }, { workflowIds: ["person-lookup"] }, { workflowIds: ["person-lookup", "person-lookup"] },
  { workflow: "person-lookup", workflowIds: ["person-lookup", "separations"] },
  { outcomes: [] }, { outcomes: ["pending"] }, { outcomes: ["pending", "pending"] },
  { outcome: "pending", outcomes: ["pending", "cancelled"] }, { sort: "person" },
])("rejects contradictory or noncanonical Records filters %j", filters => {
  expect(DailyRecordsSelectionSchema.safeParse({ ...dates, workflowIds: ["person-lookup", "separations"],
    outcomes: ["pending", "cancelled"], sort: "person-asc" }).success).toBe(true);
  expect(DailyRecordsSelectionSchema.safeParse({ ...dates, ...filters }).success).toBe(false);
  expect(DailyRecordsViewSchema.safeParse({ ...query, ...filters }).success).toBe(false);
  expect(DailyRecordsQuerySchema.safeParse({ ...query, ...filters }).success).toBe(false);
});

it.each(["person-asc", "person-desc", "workflow-asc", "workflow-desc", "result-asc", "result-desc", "time-asc", "time-desc"])(
  "accepts the Records sort %s", sort => {
    expect(DailyRecordsQuerySchema.safeParse({ ...query, sort }).success).toBe(true);
  },
);

it.each([
  {}, { workflowIds: ["person-lookup", "separations"] },
  { workflow: "person-lookup", workflowIds: ["person-lookup", "separations"] },
  { workflow: "person-lookup", outcome: "pending", outcomes: ["pending", "cancelled"] },
])("requires one unambiguous workflow on every Records export %j", filters => {
  expect(DailyRecordsExportRequestSchema.safeParse({
    selection: { ...query, workflow: "person-lookup", outcomes: ["pending", "cancelled"], selectionDigest: "a".repeat(64) },
    scope: "workbook", format: "xlsx",
  }).success).toBe(true);
  expect(DailyRecordsExportRequestSchema.safeParse({
    selection: { ...query, ...filters, selectionDigest: "a".repeat(64) }, scope: "workbook", format: "xlsx",
  }).success).toBe(false);
});

it.each([
  ["Synthetic person", { person: named }],
  ["Identified, name unavailable", { person: { ...named, label: null } }],
  ["Unidentified", { person: null }],
  ["Not identified, older evidence", { person: named, unavailableReason: "older-evidence-format" as const }],
  ["Identity not verified", { person: named, unavailableReason: "identity-not-verified" as const }],
  ["Identity restricted", { person: named, unavailableReason: "identity-not-verified" as const, identityRestricted: true as const }],
])("labels a Records person %s", async (label, record) => {
  const { recordIdentityLabel } = await import("../../../src/models/dashboard/daily-records.js");
  expect(recordIdentityLabel(record)).toBe(label);
});
