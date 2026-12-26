import type { z } from "zod";
import type { CompensationJob, CompensationHistoryRow } from "../../models/ui/ucpath-compensation.js";
import type { CompensationEligibilitySchema } from "../../models/workflows/comp-update/eligibility.js";
import { parseTimecardDate, formatRangeBound } from "../kronos/timecard-range.js";

type Eligibility = z.output<typeof CompensationEligibilitySchema>;
export function compensationComment(effectiveDate: string): string {
  const date = parseTimecardDate(effectiveDate, "compensation effective date");
  return `Pay Increase to $18.25 based on 10 weeks in STDT 3 position effective ${date.getMonth() + 1}/${date.getDate()}/${date.getFullYear()}.`;
}

function changedHistory(start: CompensationHistoryRow, rows: readonly CompensationHistoryRow[]): Eligibility | undefined {
  for (const row of rows) {
    const action = row.action.toLowerCase(), reason = row.actionReason.toUpperCase();
    if (row.jobCode === "004919" && (action === "promotion" || reason === "PRO")) return { state: "ineligible", reason: "promotion" };
    if (reason === "LAT" || action === "lat" || action === "lateral transfer") return { state: "ineligible", reason: "lateral-transfer" };
    if (row.positionNumber !== start.positionNumber) return { state: "ineligible", reason: "position-changed" };
    if (row.hourlyRate === null) throw new Error("Compensation history has an unreadable hourly rate");
    if (row.hourlyRate !== start.hourlyRate) return { state: "ineligible", reason: "rate-changed" };
  }
}

export function evaluateCompensationHistory(job: CompensationJob, rows: readonly CompensationHistoryRow[], throughDate: string): Eligibility {
  const history = rows.map(row => ({ ...row, date: parseTimecardDate(row.effectiveDate, "compensation history") }))
    .sort((a, b) => a.date.getTime() - b.date.getTime() || a.sequence - b.sequence);
  const identities = history.map(row => `${row.effectiveDate}:${row.sequence}`);
  if (history.length === 0 || new Set(identities).size !== identities.length) throw new Error("Compensation history is empty or has duplicate effective rows");
  const starts = history.filter((row, index) => row.jobCode === "004920" && (["hire", "rehire"].includes(row.action.toLowerCase())
    || (row.action.toLowerCase() === "promotion" || row.actionReason.toUpperCase() === "PRO") && history[index - 1]?.jobCode !== "004920"));
  const [start] = starts;
  if (start === undefined) return { state: "ineligible", reason: "no-stdt3-start" };
  if (start.hourlyRate === null) throw new Error("Compensation history has no verified starting hourly rate");
  if (start.hourlyRate !== 18) return { state: "ineligible", reason: "rate-changed" };
  const date = new Date(start.date);
  date.setDate(date.getDate() + 71);
  const effectiveDate = formatRangeBound(date);
  const changed = changedHistory(start, history.slice(history.indexOf(start) + 1));
  if (changed !== undefined) return { ...changed, effectiveDate };
  if (starts.length > 1) throw new Error("Compensation history has multiple starting rows");
  if (job.positionNumber !== start.positionNumber) return { state: "ineligible", reason: "position-changed", effectiveDate };
  if (job.jobCode !== "004920") return { state: "ineligible", reason: "not-stdt3", effectiveDate };
  if (date > parseTimecardDate(throughDate, "compensation through date")) return { state: "ineligible", reason: "future-effective-date", effectiveDate };
  return { ...job, state: "ready", stdt3StartDate: formatRangeBound(start.date), effectiveDate, throughDate };
}
