import { WORKFLOW_ERRORS } from "../../../../models/failures/error-catalog-workflow.js";
import { PROCESS_EID_RESULT_COLUMNS } from "../../../../models/workflows/process-eid/roster.js";
import type { z } from "zod";
import { ReadWorkbookResult } from "../../../../models/processing/workbooks/read-result.js";
import type { ProcessEidResult } from "../../../../models/workflows/process-eid/result.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { ProcessEidRowResult } from "../../../../models/workflows/process-eid-row/match-employee.js";
import { TaskError } from "../../../../workflow-kit/errors.js";

const skippedReasons = {
  "assigned-id": WORKFLOW_ERRORS.PROCESS_EID_ALREADY_ASSIGNED.text,
  "invalid-transaction": WORKFLOW_ERRORS.PROCESS_EID_INVALID_TRANSACTION.text,
  "missing-name": WORKFLOW_ERRORS.PROCESS_EID_MISSING_NAME.text,
};

function memberReason(member: z.output<typeof ProcessEidResult>["members"][number], repeated: boolean) {
  if (member.state === "cancelled") return WORKFLOW_ERRORS.PROCESS_EID_CANCELLED.text;
  if (member.state !== "done") return repeated
    ? WORKFLOW_ERRORS.PROCESS_EID_ROSTER_CONFLICT.text : WORKFLOW_ERRORS.PROCESS_EID_TRANSACTION_UNREADABLE.text;
  switch (member.output.state) {
    case "found": return "";
    case "pending": return WORKFLOW_ERRORS.PROCESS_EID_PENDING.text;
    case "not-found": return WORKFLOW_ERRORS.PROCESS_EID_NOT_FOUND.text;
    case "unresolved": return member.output.nameMatch === "similar"
      ? WORKFLOW_ERRORS.PROCESS_EID_NAME_SIMILAR.text : WORKFLOW_ERRORS.PROCESS_EID_NAME_MISMATCH.text;
  }
}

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
      ...resultValues(result), memberReason(member, row.conflictRows.length > 0)] };
  });
  for (const row of roster.skipped) rows.push({ id: `${row.sourceDigest}:${row.sheetId}:${row.rowId}`, values: [row.workbookId, row.workbookVersion,
    row.sheet, row.rowId, row.sourceOrder, "", "", "", row.reason, "", "", "", "", "", "", skippedReasons[row.reason]] });
  return ReadWorkbookResult.input.parse({ name: "Process EID results", table: { name: "Employee IDs", rowSubject: "record",
    columns: [...PROCESS_EID_RESULT_COLUMNS], rows: rows.toSorted((left, right) => Number(left.values[4]) - Number(right.values[4])) } });
}
