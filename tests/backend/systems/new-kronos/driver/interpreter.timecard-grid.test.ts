// @vitest-environment jsdom
import assert from "node:assert/strict";
import type { Page } from "playwright";
import { it, vi } from "vitest";
import { createNewKronosTimecardDriver } from "../../../../../src/backend/systems/new-kronos/driver/interpreter.js";
import { readSeparationTimecardTask } from "../../../../../src/backend/systems/new-kronos/tasks/read-separation-timecard.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { taskFailer } from "../../../../../src/workflow-kit/task.js";

const EMPLOYEE_ID = "10800000";
const DISPLAY_NAME = "Exampleperson, Timecard";
const RANGE = "6/1/2026";
const GRID_HEADERS = ["Schedule", "In", "Out", "Transfer", "Pay code", "Amount", "Shift", "Daily", "Period", "Absence"];

function rangeField() {
  let value = "08/27/2026";
  return {
    count: () => Promise.resolve(1),
    click: () => Promise.resolve(),
    press: () => Promise.resolve(),
    pressSequentially: (typed: string) => { value = typed; return Promise.resolve(); },
    inputValue: () => Promise.resolve(value),
  };
}

function timecardPage(evaluate: (read: () => unknown, position?: number) => Promise<unknown>): Page {
  let selected = false;
  const present = { count: () => Promise.resolve(1) };
  const absent = { count: () => Promise.resolve(0) };
  const button = { ...present, click: () => Promise.resolve() };
  const slat = document.createElement("div");
  slat.textContent = `Name ${DISPLAY_NAME} ID ${EMPLOYEE_ID}`;
  slat.append(document.createElement("krn-slats-tabular-data"));
  const controls = new Map<string, object>([
    ["Employee Search", button],
    ["Employee Search Close", absent],
    ["Search by Employee Name or ID", { ...present, fill: () => Promise.resolve() }],
    ["Search", button],
    ["Timecard", button],
    ["Select range", button],
    ["Apply", button],
    ["button.select-timeframe-button", button],
    ["#goToDropdownButton", { ...button, isEnabled: () => Promise.resolve(selected) }],
    ["#combo_inptxt", { ...present, getAttribute: () => Promise.resolve(DISPLAY_NAME) }],
    [".emp-nav-id", { ...present, textContent: () => Promise.resolve(EMPLOYEE_ID) }],
    ["#startDateTimeInput", rangeField()],
    ["#endDateTimeInput", rangeField()],
    ["#_timeFrame", { ...present, textContent: () => Promise.resolve("06/01/2026 - 06/01/2026") }],
    ["p.totals-counter", { allTextContents: () => Promise.resolve(["Total [1]", selected ? "Selected [1]" : "Selected [0]"]) }],
    ["[role='menuitemradio']", {
      ...present,
      evaluateAll: (read: (rows: Element[], selector: string) => unknown, selector: string) =>
        Promise.resolve(read([slat], selector)),
      nth: () => ({
        getByRole: () => ({ check: () => { selected = true; return Promise.resolve(); } }),
      }),
    }],
  ]);
  const control = (name: string) => {
    const locator = controls.get(name);
    assert.ok(locator, `Unexpected timecard control ${name}`);
    return locator;
  };
  return {
    frameLocator: () => ({ getByRole: () => absent, locator: () => absent }),
    getByRole: (_role: string, { name }: { name: string }) => control(name),
    locator: control,
    url: () => "https://example.test/timekeeping#/timecard",
    evaluate,
  } as unknown as Page;
}

function mountGrid(): void {
  document.body.innerHTML = `
    <div class="ui-grid-viewport"><div role="row">Mon 6/1</div></div>
    <div class="ui-grid-render-container">
      ${GRID_HEADERS.map(header => `<div class="ui-grid-header-cell">${header}</div>`).join("")}
      <div class="ui-grid-viewport">
        <div role="row">${'<div role="gridcell"></div>'.repeat(GRID_HEADERS.length)}</div>
      </div>
    </div>`;
  vi.stubGlobal("angular", { element: () => ({ isolateScope: () => ({ row: { uid: "day-1" } }) }) });
}

it.each([
  { revokeAt: "harvest", expected: ["harvest"] },
  { revokeAt: "scroll", expected: ["harvest", "scroll"] },
])("refuses the timecard task when the session is revoked during a grid $revokeAt", async ({ revokeAt, expected }) => {
  const gridOperations: string[] = [];
  const revoked = new Error("timecard session revoked");
  let current = true;
  const page = timecardPage((read, position) => {
    const operation = position === undefined ? "harvest" : "scroll";
    gridOperations.push(operation);
    const result = position === undefined ? read() : { scrollTop: position, scrollHeight: 60, clientHeight: 60 };
    if (operation === revokeAt) current = false;
    return Promise.resolve(result);
  });
  const driver = createNewKronosTimecardDriver(() => {
    if (!current) throw revoked;
  }, page, manualClock(new Date("2026-08-27T18:00:00.000Z")));
  const { contract, impl } = readSeparationTimecardTask;
  const recordData = vi.fn();
  mountGrid();
  try {
    await assert.rejects(impl.run({
      input: contract.input.parse({ emplId: EMPLOYEE_ID, rangeStart: RANGE, rangeEnd: RANGE }),
      ctx: {
        driver,
        signal: new AbortController().signal,
        log: { info() {}, warn() {}, debug() {} },
        fail: taskFailer(contract),
        recordData,
        captureScreenshot: async () => undefined,
      },
    }), error => error === revoked);
    assert.deepEqual(gridOperations, expected);
    assert.equal(recordData.mock.calls.length, 0);
  } finally {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});
