import type { Sheet } from "write-excel-file/node";
import { OPERATOR_XLSX_MEDIA_TYPE } from "../../../models/dashboard/xlsx-export.js";
import { SYSTEM_NAME } from "../../../models/dashboard/status-vocabulary.js";
import { DAILY_RECORD_ACTION_LABELS, DAILY_RECORD_RESULT_LABELS, type DailyRecordsExportRequest, type DailyRecordsExportRow } from "../../../models/dashboard/daily-records.js";
import { writeOperatorXlsx } from "./operator-xlsx-archive.js";
import { selectionDownload } from "./selection-download.js";
import { spreadsheetCsvRow } from "./spreadsheet-csv.js";

const columns = ["Pacific day", "Workflow", "Result", "Attempt", "Employee", "Identity", "Job kind", "Job number", "Document", "Action system", "Action completion",
  "Action at", "Queued at", "Finished at"] as const;

function cells(row: DailyRecordsExportRow, csv = false): (string | number)[] {
  const text = (value: string | null | undefined, preserveDigits = false) => {
    if (value == null) return "";
    return csv && preserveDigits && /^\d/u.test(value) ? `'${value}` : value;
  };
  return [row.day, text(row.workflowLabel, true), DAILY_RECORD_RESULT_LABELS[row.outcome], row.attempt, text(row.employee), row.identity,
    text(row.job?.kind), text(row.job?.number, true), text(row.document, true), text(row.action && SYSTEM_NAME[row.action.system]),
    text(row.action?.staffCheck ?? (row.action && DAILY_RECORD_ACTION_LABELS[row.action.completion])), text(row.action?.at), row.queuedAt, text(row.finishedAt)];
}

function dailySheets(rows: readonly DailyRecordsExportRow[]): Sheet<Buffer>[] {
  const days = new Map<string, DailyRecordsExportRow[]>();
  for (const row of rows) {
    const day = days.get(row.day) ?? [];
    day.push(row);
    days.set(row.day, day);
  }
  return [...days].sort(([a], [b]) => b.localeCompare(a)).map(([sheet, records]) => ({
    sheet, stickyRowsCount: 1,
    data: [
      columns.map(value => ({ value, type: String, fontWeight: "bold" })),
      ...records.map(row => cells(row).map(value => typeof value === "number" ? { value, type: Number } : { value, type: String })),
    ],
  }));
}

export async function downloadDailyRecords(rows: readonly DailyRecordsExportRow[], { format, selection }: DailyRecordsExportRequest) {
  if (format === "csv") {
    const records = rows.map(row => spreadsheetCsvRow(cells(row, true)));
    const body = [spreadsheetCsvRow(columns), ...records].join("\r\n") + "\r\n";
    return selectionDownload(body, "daily-records.csv", "text/csv; charset=utf-8", selection.selectionDigest);
  }
  const bytes = await writeOperatorXlsx(dailySheets(rows));
  return selectionDownload(bytes, "daily-records.xlsx", OPERATOR_XLSX_MEDIA_TYPE, selection.selectionDigest);
}
