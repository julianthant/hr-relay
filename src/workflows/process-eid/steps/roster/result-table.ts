import type { z } from "zod";
import { ReadWorkbookResult } from "../../../../models/processing/workbooks/read-result.js";
import type { ProcessEidResult } from "../../../../models/workflows/process-eid/result.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { ProcessEidRowResult } from "../../../../models/workflows/process-eid-row/match-employee.js";
import { TaskError } from "../../../../workflow-kit/errors.js";

function resultValues(result: z.output<typeof ProcessEidRowResult> | undefined) {
  return result === undefined ? ["", "", "", "", "", ""] : [result.ucpathName, result.nameMatch, result.matchedAgainst, result.emplId ?? "", result.approvalStatus, result.effectiveDate];
}

export function processEidResultTable(input: Pick<z.output<typeof ProcessEidResult>, "roster" | "members">) {
  const { roster, members } = input;
  if (members.length !== roster.rows.length) throw new TaskError(ReadWorkbookResult.id, "WORKBOOK_INVALID", "Process EID member results do not match the captured roster");
  const rows = roster.rows.map((row, index) => {
    const member = members[index];
    if (member === undefined) throw new TaskError(ReadWorkbookResult.id, "WORKBOOK_INVALID", "Process EID member result is missing");
    const result = member.state === "done" ? member.output : undefined;
    if (result !== undefined && canonicalJsonStringify(result.row) !== canonicalJsonStringify(row)) throw new TaskError(ReadWorkbookResult.id, "WORKBOOK_INVALID", "Process EID member result names a different source row");
    return { id: `${row.sourceDigest}:${row.sheetId}:${row.rowId}`, values: [row.workbookId, row.workbookVersion, row.sheet, row.rowId,
      row.sourceOrder, row.livedName, row.legalName === undefined ? "" : row.legalName, row.transactionNumber, result?.state ?? member.state,
      ...resultValues(result)] };
  });
  for (const row of roster.skipped) rows.push({ id: `${row.sourceDigest}:${row.sheetId}:${row.rowId}`, values: [row.workbookId, row.workbookVersion,
    row.sheet, row.rowId, row.sourceOrder, "", "", "", row.reason, "", "", "", "", "", ""] });
  return ReadWorkbookResult.input.parse({ name: "Process EID results", table: { name: "Employee IDs", rowSubject: "record",
    columns: ["Source workbook", "Version", "Worksheet", "Source row ID", "Source order", "Lived name", "Legal name", "Transaction", "Result", "UCPath name", "Name match", "Matched spelling", "Employee ID", "Approval status", "Effective date"], rows: rows.toSorted((left, right) => Number(left.values[4]) - Number(right.values[4])) } });
}
