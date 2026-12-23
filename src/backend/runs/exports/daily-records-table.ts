import { DailyRecordSchema, type DailyRecord, type DailyRecordsExportRow } from "../../../models/dashboard/daily-records.js";

function identityOf(
  person: DailyRecord["person"],
  restricted: DailyRecord["identityRestricted"],
  unavailableReason: DailyRecord["unavailableReason"],
): DailyRecordsExportRow["identity"] {
  if (restricted === true) return "restricted";
  if (person === null && unavailableReason === "older-evidence-format") return "older evidence format";
  if (person === null && unavailableReason === "identity-not-verified") return "identity not verified";
  if (person === null) return "unidentified";
  return person.label === null ? "label unavailable" : "identified";
}

export function dailyRecordsExportRows(rows: readonly DailyRecord[], label: (workflowId: string) => string): DailyRecordsExportRow[] {
  return rows.map(({ day, workflowId, outcome, attempt, action, queuedAt, finishedAt, person, identityRestricted, unavailableReason, job, document }) => ({
    day, workflowLabel: label(workflowId), outcome, attempt, action, queuedAt, finishedAt,
    employee: identityRestricted === true ? null : person?.label ?? null,
    identity: identityOf(person, identityRestricted, unavailableReason),
    job: identityRestricted !== true && DailyRecordSchema.shape.job.safeParse(job).success ? job : null,
    document: identityRestricted !== true && DailyRecordSchema.shape.document.safeParse(document).success ? document : null,
  }));
}
