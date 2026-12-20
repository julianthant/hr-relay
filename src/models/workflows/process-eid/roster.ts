import { z } from "zod";
import { ProcessEidRowInput } from "../process-eid-row/input.js";
export const PROCESS_EID_ROSTER_TYPE = "process-eid-roster";
export const PROCESS_EID_ROSTER_FIELDS = ["livedName", "transactionNumber", "eid"] as const;
export const ProcessEidSourceRow = ProcessEidRowInput.pick({ sourceDigest: true, workbookId: true, workbookVersion: true,
  sheetId: true, rowId: true, sheet: true, sourceOrder: true });
export const ProcessEidRoster = z.strictObject({
  hasRows: z.boolean(),
  rows: z.array(ProcessEidRowInput),
  skipped: z.array(ProcessEidSourceRow.extend({ reason: z.enum(["assigned-id", "invalid-transaction"]) })),
}).refine(value => value.hasRows === (value.rows.length + value.skipped.length > 0));
