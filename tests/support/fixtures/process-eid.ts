import { EidSchema } from "../../../src/rules/identity/ids.js";
import { bindRunWorkbookReference } from "../../../src/models/dashboard/workbooks.js";
import { ProcessEidRowInput, PROCESS_EID_ROW_EXAMPLE } from "../../../src/models/workflows/process-eid-row/input.js";
import { TransactionEmployeeResult } from "../../../src/models/systems/ucpath/read-transaction-employee.js";
const alternateSpelling = "Jordan Legalname";
export const processEidRow = ProcessEidRowInput.parse(PROCESS_EID_ROW_EXAMPLE);
export const processEidLookup = TransactionEmployeeResult.parse({ state: "found", transactionNumber: processEidRow.transactionNumber,
  ucpathName: processEidRow.livedName, emplId: "10000001", approvalStatus: "Approved", effectiveDate: "2026-09-28" });
export function processEidReference(options: { legal?: boolean; eid?: string; duplicate?: boolean; repeated?: number; skipped?: number } = {}) {
  const fields = ["livedName", "transactionNumber", "eid", ...(options.legal === false ? [] : ["fullName"])];
  const row = (rowId: string, values: Record<string, string>) => ({ key: `fixture-sheet#${rowId}`, state: "matched", matches: [{ sheetId: "fixture-sheet", rowId, values }] });
  const name: Record<string, string> = options.legal === false ? {} : { fullName: alternateSpelling };
  const rows = [row("fixture-row", { livedName: "Jordan Sampleworker", transactionNumber: "T009000001", eid: options.eid ?? "Pending", ...name }),
    ...(options.duplicate ? [row("assigned-row", { livedName: "Another Person", transactionNumber: "T009000001", eid: "10000002", ...name })] : [])];
  for (let i = 0; i < (options.repeated ?? 0); i++) rows.push(row(`repeated-${i}`, { livedName: "Sample Worker", transactionNumber: "T009000002", eid: "", ...name }));
  for (let i = 0; i < (options.skipped ?? 0); i++) rows.push(row(`skipped-${i}`, { livedName: "", transactionNumber: "", eid: "", ...name }));
  return bindRunWorkbookReference({ typeId: "process-eid-roster", libraryId: "fixture-library", sheetId: "fixture-sheet", expectedVersion: 1, mode: "all", fields }, {
    libraryId: "fixture-library", version: 1, worksheets: [{ sheetId: "fixture-sheet", name: "Roster" }],
    type: { id: "process-eid-roster", name: "Roster", keyFieldId: "transactionNumber", fields, defaultWorkbookId: null }, rows,
  });
}
export const processEidContext = (signal = new AbortController().signal) => ({
  signal, log: { debug() {}, info() {}, warn() {} }, recordData() {},
  fail(code: string, message: string): never { throw new Error(`${code}: ${message}`); },
});

export const processEidPeople = [
  { transactionNumber: "T009000001", ucpathName: "Jordan Sampleworker", emplId: EidSchema.parse("10000001") },
  { transactionNumber: "T009000002", ucpathName: "Avery Sampleworker", emplId: EidSchema.parse("10000002") },
  { transactionNumber: "T009000003", ucpathName: "Robin Sampleworker", emplId: EidSchema.parse("10000003") },
  { transactionNumber: "T009000004", ucpathName: "Cameron Sampleworker", emplId: EidSchema.parse("10000004") },
];
