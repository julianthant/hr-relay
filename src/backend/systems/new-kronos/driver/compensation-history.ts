import { revealCompensationWorkedDate } from "./compensation-capture.js";
import type { z } from "zod";
import { CompensationTimecardReadSchema, type CompensationTimecardDriverSchema } from "../../../../models/ui/new-kronos-compensation.js";
import { compensationTimecardWindows, foldCompensationTimecard } from "../../../../rules/comp-update/timecard.js";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";
import type { NewKronosGridReader } from "./interpreter.js";
import { NewKronosDriverError, POLL_INTERVAL_MS, tick, type KronosVisit } from "./driver-controls.js";
import { visitTimecard, readSubject } from "./timecard-visit.js";

type Driver = z.output<typeof CompensationTimecardDriverSchema>;
export function compensationWorkHistoryReader(visit: KronosVisit, readTimecard: NewKronosGridReader): Driver["readCompensationWorkHistory"] {
  return async (input, capture) => {
    let lastDateWorked: string | null = null, lastClockInDate: string | null = null;
    for (const window of compensationTimecardWindows(input.rangeStart, input.rangeEnd)) {
      visit.assertCurrent();
      const current = await visitTimecard(visit, { employeeId: input.emplId, rangeStart: window.start, rangeEnd: window.end });
      if (current.observedEmployeeId !== input.emplId || !matchesExactPersonName(current.observedDisplayName, input.expectedName)) {
        throw new NewKronosDriverError("Compensation timecard subject differs");
      }
      const read = await readTimecard({ applied: current.applied.parsed, assertCurrent: visit.assertCurrent, page: visit.page, tick,
        POLL_INTERVAL_MS, NewKronosDriverError, NewKronosRowPairingError: NewKronosDriverError });
      const after = await readSubject(visit, { employeeId: input.emplId, rangeStart: window.start, rangeEnd: window.end });
      if (!matchesExactPersonName(after.observedDisplayName, input.expectedName)) throw new NewKronosDriverError("Compensation timecard subject changed during scan");
      const latest = foldCompensationTimecard(read.rows, current.applied.parsed);
      lastDateWorked ??= latest.lastDateWorked;
      lastClockInDate ??= latest.lastClockInDate;
      visit.assertCurrent();
      if (latest.lastDateWorked !== null) await revealCompensationWorkedDate(visit, latest.lastDateWorked);
      await capture();
      if (lastDateWorked !== null && lastClockInDate !== null) break;
    }
    visit.assertCurrent();
    return CompensationTimecardReadSchema.parse({ ...input, lastDateWorked, lastClockInDate, complete: true, observedAt: visit.nowIso() });
  };
}
