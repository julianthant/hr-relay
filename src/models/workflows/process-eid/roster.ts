import { z } from "zod";
import { ProcessEidRowInput } from "../process-eid-row/input.js";
export const PROCESS_EID_ROSTER_TYPE = "process-eid-roster";
export const PROCESS_EID_ROSTER_FIELDS = ["livedName", "transactionNumber", "eid"] as const;
export const PROCESS_EID_RESULT_COLUMNS = Object.freeze(["Source workbook", "Version", "Worksheet", "Source row ID", "Source order", "Lived name", "Legal name", "Transaction",
  "Result", "UCPath name", "Name match", "Matched spelling", "Employee ID", "Approval status", "Effective date", "Reason"]);
const ProcessEidSourceRow = ProcessEidRowInput.pick({ sourceDigest: true, workbookId: true, workbookVersion: true,
  sheetId: true, rowId: true, sheet: true, sourceOrder: true });
export const ProcessEidRoster = z.strictObject({
  hasRows: z.boolean(),
  rows: z.array(ProcessEidRowInput),
  skipped: z.array(ProcessEidSourceRow.extend({ reason: z.enum(["assigned-id", "invalid-transaction", "missing-name"]) })),
}).refine(value => value.hasRows === (value.rows.length + value.skipped.length > 0));
