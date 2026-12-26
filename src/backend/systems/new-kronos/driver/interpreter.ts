import { compensationWorkHistoryReader } from "./compensation-history.js";
import type { Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import { foldSeparationTimecard, formatRangeBound } from "../../../../rules/kronos/separation-timecard.js";
import { readGrid } from "./timecard-grid-reader.js";
import {
  NEW_KRONOS_TIMECARD_DISPLAYED_EID,
  NewKronosTimecardDriverSchema,
  NewKronosTimecardReadSchema,
} from "../../../../models/ui/new-kronos-timecard.js";
import type { NewKronosTimecardDriver, NewKronosTimecardRead } from "../../../../models/ui/new-kronos-timecard.js";
import type { KronosVisit } from "./driver-controls.js";
import { POLL_INTERVAL_MS, NewKronosDriverError, tick } from "./driver-controls.js";
import { searchEmployee } from "./employee-panel.js";
import type { TimecardInput } from "./timecard-visit.js";
import { visitTimecard } from "./timecard-visit.js";
import { payRuleOperations } from "./pay-rule-operation.js";

export type NewKronosGridReader = typeof readGrid;

class NewKronosRowPairingError extends NewKronosDriverError {
  override name = "NewKronosRowPairingError";
  readonly code = "timecard-unreadable";
}

async function readSeparationTimecard(visit: KronosVisit, input: TimecardInput): Promise<NewKronosTimecardRead> {
  const { assertCurrent, page, nowIso } = visit;
  const { observedEmployeeId, observedDisplayName, requested, applied } = await visitTimecard(visit, input);
  assertCurrent();
  const { rows, headers, scrollSteps } = await readGrid({
    applied: applied.parsed, assertCurrent, page, tick, POLL_INTERVAL_MS, NewKronosDriverError, NewKronosRowPairingError,
  });
  const fold = foldSeparationTimecard(rows, applied.parsed);
  const daysCovered = new Set(rows.map((row) => `${String(row.month)}/${String(row.day)}`)).size;
  const populatedRows = rows.filter((row) =>
    row.punchIn !== "" || row.punchOut !== "" || row.payCode !== ""
    || row.amount !== "" || row.daily !== "" || row.absence !== "").length;

  assertCurrent();
  return NewKronosTimecardReadSchema.parse({
    subject: {
      observationId: NEW_KRONOS_TIMECARD_DISPLAYED_EID,
      expectedEid: input.employeeId,
      observedEmployeeId,
      observedDisplayName,
      matches: true,
    },
    range: {
      requestedStart: formatRangeBound(requested.start),
      requestedEnd: formatRangeBound(requested.end),
      observedLabel: applied.label,
      observedStart: formatRangeBound(applied.parsed.start),
      observedEnd: formatRangeBound(applied.parsed.end),
      applied: true,
    },
    grid: {
      columnHeaders: headers,
      scrollSteps,
      daysCovered,
      populatedRows,
      lastPunchDate: fold.lastPunchDate,
      punchDates: fold.punchDates,
      sickDates: fold.sickDates,
      holidayDates: fold.holidayDates,
      payCodeDays: fold.payCodeDays,
      unclassifiedPayCodes: fold.unclassifiedPayCodes,
    },
    observedAt: nowIso(),
  });
}

export function createNewKronosTimecardDriver(assertCurrent: () => void, page: Page, clock: Clock): NewKronosTimecardDriver {
  const nowIso = (): string => IsoInstantSchema.parse(clock.now().toISOString());
  const visit = { assertCurrent, page, clock, nowIso };
  const driver: NewKronosTimecardDriver = {
    system: "new-kronos",
    readCompensationWorkHistory: compensationWorkHistoryReader(visit, readGrid),
    ...payRuleOperations(visit),
    searchEmployee: input => searchEmployee(visit, input),
    readSeparationTimecard: input => readSeparationTimecard(visit, input),
  };
  return NewKronosTimecardDriverSchema.parse(driver);
}
