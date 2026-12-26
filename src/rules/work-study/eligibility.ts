import { sha256Hex } from "../validation/sha256.js";
import { FingerprintSchema } from "../identity/ids.js";
import { matchesExactPersonName } from "../matching/name-match.js";
import type { z } from "zod";
import type { UcpathCandidate } from "../../models/systems/ucpath/search-person-org.js";
import type { Assignment, WorkStudyDateDecision } from "../../models/systems/ucpath/read-work-study-assignment.js";
import type { UcpathPayPathWorkStudyTarget } from "../../models/ui/ucpath-paypath.js";
import type { NewKronosTimecardRead } from "../../models/ui/new-kronos-timecard.js";
import { laterOf, pacificCalendarDay, parseSeparationDate, requireEpoch } from "../time/separation-calendar.js";

export function activeAssignment(rows: readonly UcpathCandidate[], target: UcpathPayPathWorkStudyTarget) {
  if (rows.some(row => row.emplId !== target.emplId || !matchesExactPersonName(row.name, target.expectedName) || !row.positionNumber || !row.emplRecord)) return;
  const matches = rows.filter(row => row.positionNumber === target.positionNumber);
  const row = matches[0];
  if (matches.length !== 1 || !row?.emplRecord || !/^\d+$/u.test(row.emplRecord)
    || rows.filter(other => other.emplRecord === row.emplRecord).length !== 1
    || row.employeeStatus !== "active" || !/^active$/iu.test(row.hrStatus.trim())) return;
  if (row.terminationDate !== "" || row.terminationReason !== "") return;
  return { emplRecord: row.emplRecord, hireDate: row.startDate };
}

export function resolveWorkStudyDate(requested: string, hire: string, check: { alert?: string; historyDate?: string }) {
  const original = requireEpoch(requested, "requested date");
  if (check.alert === undefined) {
    if (parseSeparationDate(hire) === null || requireEpoch(hire, "hire date") > original) return;
    return { source: "active-assignment", hireDate: hire, correction: false } as const;
  }
  const message = check.alert.trim().replace(/\s+/gu, " ");
  const reason = /^(?:the )?effective date (?:is earlier than|cannot be (?:earlier than|before)|precedes) (?:the )?(.+)$/iu.exec(message)?.[1];
  if (!reason) return;
  const shown = /^(?:employee['’]s )?most recent hire date(?: of|:)? (\d{2}\/\d{2}\/\d{4})\.?$/iu.exec(reason)?.[1];
  const history = /^position['’]s first effective date\.?$/iu.test(reason);
  const date = history ? check.historyDate : shown;
  if (!date || parseSeparationDate(date) === null || requireEpoch(date, "hire date") <= original || (hire !== "" && hire !== date)) return;
  return { source: history ? "job-history" : "paypath-alert", hireDate: date, correction: true } as const;
}

export function dateEvidence(a: Assignment) {
  return FingerprintSchema.parse(sha256Hex(JSON.stringify([a.emplId, a.expectedName, a.emplRecord, a.positionNumber, a.requestedDate, a.hireDate, a.source])));
}

export function dateApproved(a: Assignment, approval?: z.output<typeof WorkStudyDateDecision>) {
  if (!a.correction) return approval === undefined && a.source === "active-assignment";
  return a.source !== "active-assignment" && approval?.decision === "continue" && dateEvidence(a) === approval.evidenceDigest;
}

export function monthWindow(instant: string) {
  const rangeEnd = pacificCalendarDay(instant);
  return { rangeStart: rangeEnd.replace(/\/\d{2}\//u, "/01/"), rangeEnd };
}

function sameTimecard(a: Assignment, read: NewKronosTimecardRead) {
  const { subject, range } = read;
  const { rangeStart, rangeEnd } = monthWindow(a.observedAt);
  if (!subject.matches || subject.expectedEid !== a.emplId || subject.observedEmployeeId !== a.emplId || !matchesExactPersonName(subject.observedDisplayName, a.expectedName)
    || pacificCalendarDay(read.observedAt) !== rangeEnd || !range.applied || range.requestedStart !== rangeStart || range.observedStart !== rangeStart
    || range.requestedEnd !== rangeEnd || range.observedEnd !== rangeEnd) return false;
  return true;
}

export function verifiedClockIn(a: Assignment, read: NewKronosTimecardRead) {
  if (!sameTimecard(a, read)) return;
  const { rangeStart, rangeEnd } = monthWindow(a.observedAt);
  const { grid } = read;
  const dates = grid.inPunchDates;
  if (!dates?.length || grid.daysCovered !== Number(rangeEnd.slice(3, 5)) || grid.populatedRows < dates.length
    || grid.columnHeaders.filter(header => header === "In").length !== 1) return;
  const floor = requireEpoch(laterOf(a.hireDate, a.requestedDate), "first eligible date");
  const end = requireEpoch(rangeEnd, "today");
  const start = requireEpoch(rangeStart, "month start");
  for (const date of dates) {
    const at = parseSeparationDate(date);
    if (at === null || at < start || at > end || !grid.punchDates.includes(date)) return;
  }
  return dates.find(date => requireEpoch(date, "In punch") >= floor);
}
