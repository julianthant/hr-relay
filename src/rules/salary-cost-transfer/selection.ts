import { z } from "zod";
import type { SctPayrollRow, SctGroup, SctPayrollSnapshot } from "../../models/ui/ucpath-salary-cost-transfer.js";
import { sha256Hex } from "../validation/sha256.js";
import { DateOnlySchema, FingerprintSchema } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";

export const SctUsDate = z.string().regex(/^\d{2}\/\d{2}\/\d{4}$/u).refine(value => {
  const [month, day, year] = value.split("/");
  return DateOnlySchema.safeParse(`${year}-${month}-${day}`).success;
});

export function payrollDatesMatch({ request, fromDate, thruDate, rows }: z.output<typeof SctPayrollSnapshot>) {
  const from = dateKey(fromDate), thru = dateKey(thruDate);
  return request.effectiveDate === from && from <= thru && rows.every(row => dateKey(row.payEndDate) >= from && dateKey(row.payEndDate) <= thru);
}

export function sctSelectionDigest({ request, fromDate, thruDate, emplRecord, rows }: z.output<typeof SctPayrollSnapshot>) {
  return FingerprintSchema.parse(sha256Hex(canonicalJsonStringify({ request, fromDate, thruDate, emplRecord, rows })));
}

function dateKey(date: string) {
  const [month, day, year] = date.split("/");
  return `${year}-${month}-${day}`;
}
function sctIsoDate(date: string) {
  return dateKey(SctUsDate.parse(date));
}
export function sctUsDate(date: string) {
  DateOnlySchema.parse(date);
  const [year, month, day] = date.split("-");
  return `${month}/${day}/${year}`;
}
export function selectSctPayroll(rows: readonly z.output<typeof SctPayrollRow>[], request: { positionNumber: string; fromDate: string; thruDate: string }, requireSelected = false) {
  const from = sctIsoDate(request.fromDate), thru = sctIsoDate(request.thruDate);
  if (from > thru || new Set(rows.map(row => row.rowId)).size !== rows.length) throw new Error("SCT_SELECTION_INVALID: payroll date range or row identity");
  for (const row of rows) if (sctIsoDate(row.payEndDate) < from || sctIsoDate(row.payEndDate) > thru) throw new Error("SCT_SELECTION_INVALID: payroll row outside date range");
  const eligible = rows.filter(row => row.positionNumber === request.positionNumber && !row.disabled);
  if (!eligible.length || requireSelected && (rows.some(row => row.selected && (row.disabled || row.positionNumber !== request.positionNumber)) || eligible.some(row => !row.selected))) {
    throw new Error("SCT_SELECTION_INVALID: exact eligible payroll set was not selected");
  }
  return eligible;
}
export function sctCommentText(dateGroups: readonly (readonly string[])[]) {
  const dates = [...new Set(dateGroups.flat())].sort((a, b) => dateKey(a).localeCompare(dateKey(b)));
  return { dates, comment: `Retroactively charging Work Study for PPE ${dates.join(", ")}.` };
}
export function sctComment(dateGroups: readonly (readonly string[])[]) {
  if (!dateGroups.length || dateGroups.some(group => !group.length)) throw new Error("SCT_PERIODS_INVALID: empty Pay Period End Date table");
  const { dates, comment } = sctCommentText(dateGroups);
  dates.forEach(date => SctUsDate.parse(date));
  if (comment.length > 254) throw new Error("SCT_PERIODS_INVALID: Requester Comments exceed 254 characters");
  return { dates, comment };
}
export function matchesSctGroups(groups: readonly z.output<typeof SctGroup>[], selected: readonly z.output<typeof SctPayrollRow>[]) {
  if (new Set(groups.map(group => group.groupId)).size !== groups.length) return false;
  const remaining = new Map(selected.map(row => [row.rowId, row.payEndDate]));
  for (const group of groups) {
    const periods = new Set<string>();
    for (const id of group.rowIds) {
      const date = remaining.get(id);
      if (date === undefined) return false;
      remaining.delete(id);
      periods.add(date);
    }
    if (periods.size !== group.dates.length || !group.dates.every(date => periods.delete(date))) return false;
  }
  return remaining.size === 0;
}
export function validateSctGroups(groups: readonly z.output<typeof SctGroup>[], selected: readonly z.output<typeof SctPayrollRow>[]) {
  if (!matchesSctGroups(groups, selected)) throw new Error("SCT_PERIODS_INVALID: redistribution members differ from selected payroll");
  sctComment(groups.map(group => group.dates));
  return groups;
}
