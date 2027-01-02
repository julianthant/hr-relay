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
    attempt: 1, person: { key: personKey, label: " \t=1+2" }, job: { kind: "position-number", number: "00123456" }, document: "Emergency Contact · page 1",
    outcome: "pending", action: { system: "ucpath", completion: "save-verify", at: "2026-08-04T07:00:00.000Z" }, queuedAt: "2026-08-04T06:59:00.000Z", finishedAt: null,
    link: { section: "logs", runId },
  });
  expect(DailyRecordSchema.safeParse({ ...row, job: "00123456" }).success).toBe(false);
  expect(DailyRecordSchema.safeParse({ ...row, job: { ...row.job, extra: true } }).success).toBe(false);
  const artifact = "00000000-0000-4000-8000-000000000004";
  expect(DailyRecordSchema.safeParse({ ...row, document: artifact }).success).toBe(false);
  const rows = dailyRecordsExportRows([
    row,
    { ...row, id: "private-second-key", person: { key: personKey, label: "Example, Fern" }, job: { kind: "employment-record-number", number: "0002" }, document: artifact },
    { ...row, person: null },
    { ...row, person: { key: personKey, label: null } },
    { ...row, person: null, identityRestricted: true, job: { kind: "position-number", number: "777000" }, document: "Emergency Contact · page 9" },
    { ...row, person: null, unavailableReason: "older-evidence-format" },
    { ...row, person: null, unavailableReason: "identity-not-verified" },
  ], () => "Example workflow");
  expect(rows.map(({ employee, identity, job, document }) => [employee, identity, job?.kind ?? null, job?.number ?? null, document])).toEqual([
    [" \t=1+2", "identified", "position-number", "00123456", "Emergency Contact · page 1"], ["Example, Fern", "identified", "employment-record-number", "0002", null],
    [null, "unidentified", "position-number", "00123456", "Emergency Contact · page 1"], [null, "label unavailable", "position-number", "00123456", "Emergency Contact · page 1"],
    [null, "restricted", null, null, null], [null, "older evidence format", "position-number", "00123456", "Emergency Contact · page 1"],
    [null, "identity not verified", "position-number", "00123456", "Emergency Contact · page 1"],
  ]);
  const request = DailyRecordsExportRequestSchema.parse({
    selection: { month: "2026-08", from: row.day, to: row.day, workflow: row.workflowId, selectionDigest: "a".repeat(64) },
    scope: "day", format: "csv",
  });
  const csv = await downloadDailyRecords(rows, request);
  expect(csv.headers.get("content-disposition")).toBe('attachment; filename="daily-records.csv"');
  const contents = await csv.text();
  expect(contents).toMatch(/^Pacific day,Workflow,Result,/u);
  expect(contents).toContain("2026-08-03,Example workflow,Pending,1,' \t=1+2,identified,position-number,'00123456,Emergency Contact · page 1,UCPath,Saved and verified");
  expect(contents).toContain("employment-record-number,'0002,");
  expect(contents).toContain("older evidence format");
  expect(contents).toContain("identity not verified");
  for (const privateValue of [runId, row.id, personKey, artifact, "777000", "Emergency Contact · page 9"]) {
    expect(contents).not.toContain(privateValue);
    expect(JSON.stringify(rows)).not.toContain(privateValue);
  }
  const xlsx = await downloadDailyRecords(rows, { ...request, format: "xlsx" });
  const sheets = await readXlsxFile(Buffer.from(await xlsx.arrayBuffer()));
  expect(sheets[0]?.sheet).toBe(row.day);
  expect(sheets[0]?.data[0]).toEqual([
    "Pacific day", "Workflow", "Result", "Attempt", "Employee", "Identity", "Job kind", "Job number", "Document",
    "Action system", "Action completion", "Action at", "Queued at", "Finished at",
  ]);
  expect(sheets[0]?.data[1]?.slice(0, 9)).toEqual([row.day, "Example workflow", "Pending", 1, "=1+2", "identified", "position-number", "00123456", "Emergency Contact · page 1"]);
  expect(sheets[0]?.data[1]?.slice(9, 12)).toEqual(["UCPath", "Saved and verified", row.action?.at]);
  expect(sheets[0]?.data[2]?.slice(6, 8)).toEqual(["employment-record-number", "0002"]);
});

it("keeps the newest day tab first and the chosen order inside each tab", async () => {
  const runId = "00000000-0000-4000-8000-000000000001";
  const row = (label: string, day: string) => DailyRecordSchema.parse({
    id: label, workflowId: "person-lookup", day, runId, parentRunId: null, itemId: runId, attempt: 1,
    person: { key: "b".repeat(64), label }, job: null, document: null, outcome: "completed", action: null,
    queuedAt: `${day}T19:00:00.000Z`, finishedAt: null, link: { section: "logs", runId },
  });
  const rows = dailyRecordsExportRows([
    row("Example, Ash", "2026-08-03"), row("Example, Birch", "2026-08-05"), row("Example, Cedar", "2026-08-03"),
    row("Example, Dogwood", "2026-08-04"), row("Example, Elm", "2026-08-05"),
  ], () => "Person Lookup");
  const xlsx = await downloadDailyRecords(rows, DailyRecordsExportRequestSchema.parse({
    selection: { month: "2026-08", from: "2026-08-03", to: "2026-08-05", workflow: "person-lookup", selectionDigest: "a".repeat(64) },
    scope: "range", format: "xlsx",
  }));
  const sheets = await readXlsxFile(Buffer.from(await xlsx.arrayBuffer()));
  expect(sheets.map(({ sheet, data }) => [sheet, data.slice(1).map(cells => cells[4])])).toEqual([
    ["2026-08-05", ["Example, Birch", "Example, Elm"]],
    ["2026-08-04", ["Example, Dogwood"]],
    ["2026-08-03", ["Example, Ash", "Example, Cedar"]],
  ]);
});
