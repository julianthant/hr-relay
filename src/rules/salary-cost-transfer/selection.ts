import type { z } from "zod";
import { SctUsDate, type SctPayrollRow, type SctGroup } from "../../models/ui/ucpath-salary-cost-transfer.js";
import { DateOnlySchema } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";

function sctIsoDate(date: string) {
  SctUsDate.parse(date);
  const [month, day, year] = date.split("/");
  return DateOnlySchema.parse(`${year}-${month}-${day}`);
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
export function sctComment(dateGroups: readonly (readonly string[])[]) {
  if (!dateGroups.length || dateGroups.some(group => !group.length)) throw new Error("SCT_PERIODS_INVALID: empty Pay Period End Date table");
  const dates = [...new Map(dateGroups.flat().map(date => [sctIsoDate(date), date])).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, date]) => date);
  const comment = `Retroactively charging Work Study for PPE ${dates.join(", ")}.`;
  if (comment.length > 254) throw new Error("SCT_PERIODS_INVALID: Requester Comments exceed 254 characters");
  return { dates, comment };
}
export function validateSctGroups(groups: readonly z.output<typeof SctGroup>[], selected: readonly z.output<typeof SctPayrollRow>[]) {
  if (new Set(groups.map(group => group.groupId)).size !== groups.length) throw new Error("SCT_PERIODS_INVALID: repeated redistribution group");
  const actual = sctComment(groups.map(group => group.dates)).dates, expected = sctComment([selected.map(row => row.payEndDate)]).dates;
  if (canonicalJsonStringify(actual) !== canonicalJsonStringify(expected)) throw new Error("SCT_PERIODS_INVALID: redistribution periods differ from selected payroll");
  return groups;
}
