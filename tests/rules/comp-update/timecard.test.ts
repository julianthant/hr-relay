import assert from "node:assert/strict";
import { it } from "vitest";
import { compensationTimecardWindows, foldCompensationTimecard, hasCurrentPacificMonthClockIn } from "../../../src/rules/comp-update/timecard.js";
import { TimecardGridRowSchema } from "../../../src/rules/kronos/separation-timecard.js";
import { parseTimecardDate } from "../../../src/rules/kronos/timecard-range.js";

const range = { start: parseTimecardDate("08/01/2026", "start"), end: parseTimecardDate("08/03/2026", "end") };
const row = (day: number, patch: Record<string, string>) => TimecardGridRowSchema.parse({
  month: 8, day, rawDateCell: "", schedule: "", punchIn: "", punchOut: "", transfer: "", payCode: "",
  amount: "", shift: "", daily: "", period: "", absence: "", ...patch });

it("requires a punch and positive Daily hours while tracking the latest clock-in separately", () => {
  const result = foldCompensationTimecard([row(1, { punchIn: "8:00 AM", daily: "8:00" }), row(2, { punchOut: "5:00 PM", daily: "4.5" }), row(3, { punchIn: "8:00 AM", daily: "0" })], range);
  assert.deepEqual(result, { lastDateWorked: "08/02/2026", lastClockInDate: "08/03/2026" });
  assert.equal(hasCurrentPacificMonthClockIn(result.lastClockInDate, "08/03/2026"), true);
  assert.equal(hasCurrentPacificMonthClockIn("07/31/2026", "08/03/2026"), false);
});

it("does not infer worked hours from a pay code and refuses partial or unreadable grids", () => {
  assert.deepEqual(foldCompensationTimecard([row(1, { payCode: "Holiday", daily: "8" }), row(2, {}), row(3, {})], range), { lastDateWorked: null, lastClockInDate: null });
  assert.throws(() => foldCompensationTimecard([row(1, {})], range));
  assert.throws(() => foldCompensationTimecard([row(1, { punchIn: "8:00 AM", daily: "?" }), row(2, {}), row(3, {})], range));
});

it.each(["9".repeat(400), `${"9".repeat(400)}:00`])("refuses nonfinite daily totals %s", daily => {
  assert.throws(() => foldCompensationTimecard([row(1, { punchIn: "8:00 AM", daily }), row(2, {}), row(3, {})], range), /Daily hours are unreadable/u);
});

it("scans bounded inclusive windows from the most recent without gaps or overlap", () => {
  assert.deepEqual(compensationTimecardWindows("07/01/2026", "08/03/2026"), [{ start: "07/29/2026", end: "08/03/2026" }, { start: "07/01/2026", end: "07/28/2026" }]);
  assert.throws(() => compensationTimecardWindows("08/03/2026", "08/01/2026"));
});

it("does not pair a zero-hour punch with a separate holiday row", () => {
  const rows = [row(1, { punchIn: "8:00 AM", daily: "0" }), row(1, { payCode: "Holiday", daily: "8" }), row(2, {}), row(3, {})];
  assert.deepEqual(foldCompensationTimecard(rows, range), { lastDateWorked: null, lastClockInDate: "08/01/2026" });
});

it.each(["99:99 AM", "00:30 AM", "12:60 PM", "13:15 PM", "8:00 AM 9:00 AM"])("refuses malformed punches %s", punch => {
  for (const field of ["punchIn", "punchOut"]) {
    const rows = [row(1, { [field]: punch, daily: "8" }), row(2, {}), row(3, {})];
    assert.throws(() => foldCompensationTimecard(rows, range), /punch/u);
  }
});
