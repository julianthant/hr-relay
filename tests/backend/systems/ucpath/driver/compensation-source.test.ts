import assert from "node:assert/strict";
import { it } from "vitest";
import { selectCompensationJob } from "../../../../../src/backend/systems/ucpath/driver/compensation-source.js";
import { joinCompensationHistory } from "../../../../../src/backend/systems/ucpath/driver/compensation-history.js";
import { PersonOrgDetailSchema } from "../../../../../src/backend/systems/ucpath/driver/person-org-detail.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";

const eid = EidSchema.parse("10000001");
const assignment = (record: string, department = "Housing Dining Hospitality") => [record, "04/01/2026", "Active", "SDCMP", "40012345", "000412", department, "004920", "STDT 3", "", "1", "2"];
const detail = (cells: string[][]) => PersonOrgDetailSchema.parse({ observedEid: eid, displayedName: "Lee, Jordan", employmentInstances: "already-complete",
  instances: [{ cells, dates: { startDate: "04/01/2026", terminationDate: "", terminationReason: "" } }] });
const left = [["EMP", "0", "04/01/2026", "0"]];
const grids = () => [
  { grid: { leftIds: ["0"], rightIds: ["0"], left, right: [["Hire", "HIR", "", ""]] }, rateColumn: 0 },
  { grid: { leftIds: ["0"], rightIds: ["0"], left, right: [["004920", "STDT 3"]] }, rateColumn: 0 },
  { grid: { leftIds: ["0"], rightIds: ["0"], left, right: [["40012345", "", "", "000412", "Housing", "", "SDCMP"]] }, rateColumn: 0 },
  { grid: { leftIds: ["0"], rightIds: ["0"], left, right: [["18.00"]] }, rateColumn: 0 },
];

it("selects exactly one active HDH record while allowing a concurrent non-HDH job", () => {
  assert.equal(selectCompensationJob(detail([assignment("0"), assignment("1", "Campus Library")]), eid)?.emplRecord, "0");
  assert.equal(selectCompensationJob(detail([assignment("1", "Campus Library")]), eid), undefined);
  assert.throws(() => selectCompensationJob(detail([assignment("0"), assignment("1")]), eid), /multiple active HDH/u);
  assert.throws(() => selectCompensationJob(detail([assignment("0")]), EidSchema.parse("10000002")), /subject differs/u);
});

it("joins all four complete history tabs by record, date and sequence", () => {
  assert.deepEqual(joinCompensationHistory(grids(), "0"), [{ effectiveDate: "04/01/2026", sequence: 0, action: "Hire", actionReason: "HIR",
    jobCode: "004920", positionNumber: "40012345", hourlyRate: 18 }]);
  const changed = grids();
  changed[3].grid.left = [["EMP", "0", "04/02/2026", "0"]];
  assert.throws(() => joinCompensationHistory(changed, "0"), /different effective rows/u);
  const duplicate = grids();
  duplicate[0].grid.leftIds = ["0", "1"];
  duplicate[0].grid.rightIds = ["0", "1"];
  duplicate[0].grid.left = [...left, ...left];
  duplicate[0].grid.right = [...duplicate[0].grid.right, ...duplicate[0].grid.right];
  assert.throws(() => joinCompensationHistory(duplicate, "0"), /duplicate/u);
  assert.throws(() => joinCompensationHistory(grids().slice(1), "0"), /four tabs/u);
});

function concurrentRecords() {
  const tabs = grids();
  for (const { grid } of tabs) {
    grid.left = [...left, ["EMP", "1", "04/02/2026", "0"]];
    grid.leftIds = ["0", "1"];
    grid.rightIds = ["1", "0"];
    grid.right = [["other"], ...grid.right];
  }
  tabs[3].grid.right[0] = ["25.00"];
  return tabs;
}

it("joins reordered panes by row identity before selecting the employment record", () => {
  const history = joinCompensationHistory(concurrentRecords(), "0");
  assert.deepEqual(history.map(row => [row.effectiveDate, row.hourlyRate]), [["04/01/2026", 18]]);
});

it.each([["0", "0"], ["0", "2"], ["", "0"]])("refuses an ambiguous or unmatched pane row %s and %s", (first, second) => {
  const tabs = concurrentRecords();
  tabs[3].grid.rightIds = [first, second];
  assert.throws(() => joinCompensationHistory(tabs, "0"), /row identity/u);
});
