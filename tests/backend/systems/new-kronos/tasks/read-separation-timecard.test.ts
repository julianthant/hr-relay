import assert from "node:assert/strict";
import { it } from "vitest";
import { readSeparationTimecardTask } from "../../../../../src/backend/systems/new-kronos/tasks/read-separation-timecard.js";
import { ReadSeparationTimecardOutputSchema } from "../../../../../src/models/systems/new-kronos/read-separation-timecard.js";
import type { DataPoint } from "../../../../../src/rules/workflow/task-provenance.js";
import { taskFailer } from "../../../../../src/workflow-kit/task.js";
import { createDeterministicNewKronosDriver } from "../../../../support/helpers/dashboard/served-fixtures/new-kronos-fake.js";

const EMPLOYEE_ID = "10776990";
const PUNCH_DATES = ["06/01/2026", "06/12/2026"];

it("reads a separation timecard from driver output that carries In-punch dates", async () => {
  const driver = createDeterministicNewKronosDriver({
    employeeId: EMPLOYEE_ID, displayName: "Exampleperson, Timecard", punchDates: PUNCH_DATES,
    now: () => new Date("2026-08-27T18:00:00.000Z"), hold: async () => undefined,
  });
  const window = { rangeStart: "06/01/2026", rangeEnd: "06/30/2026" };
  const driverRead = await driver.readSeparationTimecard({ employeeId: EMPLOYEE_ID, ...window });
  assert.deepEqual(driverRead.grid.inPunchDates, PUNCH_DATES);
  const recorded: DataPoint[] = [];
  const { contract, impl } = readSeparationTimecardTask;
  const output = await impl.run({
    input: contract.input.parse({ emplId: EMPLOYEE_ID, ...window }),
    ctx: {
      driver,
      signal: new AbortController().signal,
      log: { info() {}, warn() {}, debug() {} },
      fail: taskFailer(contract),
      recordData: entries => { recorded.push(...[entries].flat()); },
      captureScreenshot: async () => undefined,
    },
  });
  const { inPunchDates: _inPunchDates, ...separationGrid } = driverRead.grid;
  assert.deepEqual(output, ReadSeparationTimecardOutputSchema.parse({ subject: driverRead.subject, range: driverRead.range, grid: separationGrid }));
  assert.equal(Object.hasOwn(output.grid, "inPunchDates"), false);
  assert.deepEqual(output.grid.punchDates, PUNCH_DATES);
  assert.deepEqual(recorded, [
    { direction: "read", field: "subject", value: output.subject },
    { direction: "read", field: "range", value: output.range },
    { direction: "read", field: "grid", value: output.grid },
  ]);
  assert.throws(() => ReadSeparationTimecardOutputSchema.parse({ ...output, grid: { ...output.grid, inPunchDates: PUNCH_DATES } }));
});
