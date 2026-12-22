import readXlsxFile from "read-excel-file/node";
import { expect, it } from "vitest";
import { downloadDailyRecords } from "../../../../src/backend/runs/exports/daily-records-download.js";
import { dailyRecordsExportRows } from "../../../../src/backend/runs/exports/daily-records-table.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { DailyRecordSchema, DailyRecordsExportRequestSchema } from "../../../../src/models/dashboard/daily-records.js";

it("exports authorized display fields and preserves spreadsheet text", async () => {
  const runId = "00000000-0000-4000-8000-000000000001";
  const personKey = FingerprintSchema.parse("b".repeat(64));
  const row = DailyRecordSchema.parse({
    id: "private-row-key", workflowId: "007e2", day: "2026-08-03", runId, parentRunId: null, itemId: runId,
    attempt: 1, person: { key: personKey, label: " \t=1+2" }, job: "00123456", document: "Emergency Contact · page 1",
    outcome: "pending", action: null, queuedAt: "2026-08-04T06:59:00.000Z", finishedAt: null,
    link: { section: "logs", runId },
  });
  const artifact = "00000000-0000-4000-8000-000000000004";
  expect(DailyRecordSchema.safeParse({ ...row, document: artifact }).success).toBe(false);
  const rows = dailyRecordsExportRows([
    row,
    { ...row, id: "private-second-key", person: { key: personKey, label: "Example, Fern" }, job: "0002", document: artifact },
    { ...row, person: null },
    { ...row, person: { key: personKey, label: null } },
    { ...row, person: null, identityRestricted: true, job: "777000", document: "Emergency Contact · page 9" },
    { ...row, person: null, unavailableReason: "older-evidence-format" },
    { ...row, person: null, unavailableReason: "identity-not-verified" },
  ]);
  expect(rows.map(({ employee, identity, job, document }) => [employee, identity, job, document])).toEqual([
    [" \t=1+2", "identified", "00123456", "Emergency Contact · page 1"], ["Example, Fern", "identified", "0002", null],
    [null, "unidentified", "00123456", "Emergency Contact · page 1"], [null, "label unavailable", "00123456", "Emergency Contact · page 1"],
    [null, "restricted", null, null], [null, "older evidence format", "00123456", "Emergency Contact · page 1"],
    [null, "identity not verified", "00123456", "Emergency Contact · page 1"],
  ]);
  const request = DailyRecordsExportRequestSchema.parse({
    selection: { month: "2026-08", from: row.day, to: row.day, workflow: row.workflowId, selectionDigest: "a".repeat(64) },
    scope: "day", format: "csv",
  });
  const csv = await downloadDailyRecords(rows, request);
  expect(csv.headers.get("content-disposition")).toBe('attachment; filename="daily-records.csv"');
  const contents = await csv.text();
  expect(contents).toContain("2026-08-03,'007e2,pending,1,' \t=1+2,identified,'00123456,Emergency Contact · page 1");
  expect(contents).toContain("older evidence format");
  expect(contents).toContain("identity not verified");
  for (const privateValue of [runId, row.id, personKey, artifact, "777000", "Emergency Contact · page 9"]) {
    expect(contents).not.toContain(privateValue);
    expect(JSON.stringify(rows)).not.toContain(privateValue);
  }
  const xlsx = await downloadDailyRecords(rows, { ...request, format: "xlsx" });
  const sheets = await readXlsxFile(Buffer.from(await xlsx.arrayBuffer()));
  expect(sheets[0]?.sheet).toBe(row.day);
  expect(sheets[0]?.data[1]?.slice(0, 8)).toEqual([row.day, "007e2", "pending", 1, "=1+2", "identified", "00123456", "Emergency Contact · page 1"]);
});
