import { I9_ID_MISMATCH } from "./retention.js";
import type { I9CheckRow } from "../../models/workflows/i9-check/check.js";
import { I9CheckRowsSchema } from "../../models/workflows/i9-check/check.js";
import { WorkbookTableSchema } from "../../models/processing/workbooks/read-result.js";
import { EID_PATTERN } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";

export function i9CheckWorkbookTable(rows: readonly I9CheckRow[]) {
  return WorkbookTableSchema.parse({ name: "I-9 Check", rowSubject: "person", columns: [
    "Employee Name", "PPS EID", "UCPATH Employee ID", "Hire Date (from I-9)", "Separation Date",
    "Found in UCPath?", "Action", "Reviewer Name", "Notes",
  ], rows: rows.map(row => ({ id: row.recordId, values: [row.employeeName, row.ppsEid, row.ucpathEmplId,
    row.hireDate, row.separationDate,
    row.foundInUcpath === I9_ID_MISMATCH.foundInUcpath && row.notes === I9_ID_MISMATCH.notes ? I9_ID_MISMATCH.label : row.foundInUcpath,
    row.foundInUcpath === "Yes" && EID_PATTERN.test(row.ucpathEmplId) ? row.action : "",
    row.reviewerName, row.notes] })) });
}

export function i9CheckTrackerTable(records: readonly Readonly<{ payload: unknown; projectedAt: string }>[]) {
  const people = new Map<string, { row: I9CheckRow; projectedAt: string }>();
  const observations = new Map<string, I9CheckRow>();
  for (const record of records) for (const row of I9CheckRowsSchema.parse(record.payload).rows) {
    const observationKey = JSON.stringify([row.recordId, record.projectedAt]);
    const observation = observations.get(observationKey);
    if (observation !== undefined && canonicalJsonStringify(observation) !== canonicalJsonStringify(row)) {
      throw new Error("i9-check-tracker-conflicting-observations");
    }
    observations.set(observationKey, row);
    const previous = people.get(row.recordId);
    if (previous === undefined || previous.projectedAt < record.projectedAt) people.set(row.recordId, { row, projectedAt: record.projectedAt });
  }
  return i9CheckWorkbookTable([...people.values()].map(value => value.row));
}
