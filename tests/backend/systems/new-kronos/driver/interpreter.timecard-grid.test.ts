// @vitest-environment jsdom
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright";
import { it, vi } from "vitest";
import { createNewKronosTimecardDriver } from "../../../../../src/backend/systems/new-kronos/driver/interpreter.js";
import { readSeparationTimecardTask } from "../../../../../src/backend/systems/new-kronos/tasks/read-separation-timecard.js";
import { NEW_KRONOS_NO_RESULTS_SENTINEL } from "../../../../../src/models/ui/new-kronos-timecard.js";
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

function timecardPage(
  evaluate: (read: (position?: number) => unknown, position?: number) => Promise<unknown>,
  { trace = [], emptySearch = false, sentinelCount }: {
    trace?: string[];
    emptySearch?: boolean;
    sentinelCount?: () => number;
  } = {},
): Page {
  let selected = false;
  let searchOpen = false;
  let submitted = false;
  const present = { count: () => Promise.resolve(1) };
  const absent = { count: () => Promise.resolve(0) };
  const button = { ...present, click: () => Promise.resolve() };
  const action = (perform: () => void) => ({ ...present, click: () => { perform(); return Promise.resolve(); } });
  const slat = document.createElement("div");
  slat.textContent = `Name ${DISPLAY_NAME} ID ${EMPLOYEE_ID}`;
  slat.append(document.createElement("krn-slats-tabular-data"));
  const controls = new Map<string, object>([
    ["Employee Search", action(() => { searchOpen = true; })],
    ["Employee Search Close", {
      ...action(() => { searchOpen = false; trace.push("close search"); }),
      count: () => Promise.resolve(Number(searchOpen)),
    }],
    ["Search by Employee Name or ID", {
      count: () => Promise.resolve(Number(searchOpen && !submitted)),
      fill: () => Promise.resolve(),
    }],
    ["Search", action(() => { submitted = true; })],
    ["Timecard", action(() => { trace.push("open timecard"); })],
    ["Select range", button],
    ["Apply", action(() => { trace.push("apply range"); })],
    ["button.select-timeframe-button", button],
    ["#goToDropdownButton", { ...button, isEnabled: () => Promise.resolve(selected) }],
    ["#combo_inptxt", { ...present, getAttribute: () => Promise.resolve(DISPLAY_NAME) }],
    [".emp-nav-id", {
      ...present,
      textContent: () => { trace.push("read employee"); return Promise.resolve(EMPLOYEE_ID); },
    }],
    ["#startDateTimeInput", rangeField()],
    ["#endDateTimeInput", rangeField()],
    ["#_timeFrame", { ...present, textContent: () => Promise.resolve("06/01/2026 - 06/01/2026") }],
    ["p.totals-counter", { allTextContents: () => Promise.resolve(["Total [1]", selected ? "Selected [1]" : "Selected [0]"]) }],
    ["[role='menuitemradio']", {
      count: emptySearch ? absent.count : present.count,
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
  const sentinel = { count: () => Promise.resolve(sentinelCount?.() ?? 0) };
  return {
    frameLocator: () => ({ getByRole: () => absent, locator: () => absent, getByText: () => absent }),
    getByRole: (_role: string, { name }: { name: string }) => control(name),
    getByText: (text: string) => { assert.equal(text, NEW_KRONOS_NO_RESULTS_SENTINEL); return sentinel; },
    locator: control,
    url: () => "https://example.test/timekeeping#/timecard",
    evaluate,
  } as unknown as Page;
}

function mountGrid(): void {
  document.body.innerHTML = `
    <div class="ui-grid-render-container">
      <div class="ui-grid-header-cell">Schedule</div>
      <div class="ui-grid-viewport"><div role="row">Mon 6/1</div></div>
    </div>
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

it("reads the employee and body grid in one visit when a result overlaps the no-results sentinel", async () => {
  const trace: string[] = [];
  mountGrid();
  try {
    const [pinned, body] = document.querySelectorAll(".ui-grid-viewport");
    assert.ok(pinned && body);
    Object.defineProperties(body, { clientHeight: { value: 60 }, scrollHeight: { value: 60 } });
    const out = body.querySelectorAll("[role=gridcell]").item(2);
    out.textContent = "5:00 PM";
    const page = timecardPage((read, position) => {
      trace.push(position === undefined ? "harvest" : "scroll");
      if (position !== undefined) {
        pinned.scrollTop = 10;
        body.scrollTop = 20;
      }
      const observed: unknown = runInNewContext(`(${read.toString()})(position)`, { document, window, position });
      if (position !== undefined) {
        assert.equal(pinned.scrollTop, 0);
        assert.equal(body.scrollTop, 0);
      }
      return Promise.resolve(observed);
    }, { trace, sentinelCount: () => 1 });
    const driver = createNewKronosTimecardDriver(() => undefined, page, manualClock(new Date("2026-08-27T18:00:00.000Z")));
    const read = await driver.readSeparationTimecard({ employeeId: EMPLOYEE_ID, rangeStart: RANGE, rangeEnd: RANGE });
    assert.deepEqual(trace, ["open timecard", "close search", "read employee", "apply range", "harvest", "scroll", "harvest", "read employee"]);
    assert.deepEqual(read.grid.columnHeaders, GRID_HEADERS);
    assert.equal(read.grid.daysCovered, 1);
    assert.deepEqual(read.grid.punchDates, ["06/01/2026"]);
    assert.deepEqual(read.grid.inPunchDates, []);
  } finally {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});

it("requires the no-results sentinel to remain visible for consecutive polls", async () => {
  let polls = 0;
  const clock = manualClock(new Date("2026-08-27T18:00:00.000Z"));
  const page = timecardPage(() => Promise.reject(new Error("Unexpected timecard visit")), {
    emptySearch: true,
    sentinelCount: () => {
      clock.advanceMonotonic(200);
      polls++;
      return polls === 15 ? 0 : 1;
    },
  });
  const driver = createNewKronosTimecardDriver(() => undefined, page, clock);
  vi.useFakeTimers();
  try {
    const [read] = await Promise.all([
      driver.searchEmployee({ employeeId: EMPLOYEE_ID, searchTimeoutMs: 6_000 }),
      vi.advanceTimersByTimeAsync(6_000),
    ]);
    assert.equal(read.state, "no-results");
    assert.equal(polls, 30);
  } finally {
    vi.useRealTimers();
  }
});

it("reads the exact compensation subject and worked date before capturing", async () => {
  const trace: string[] = [];
  mountGrid();
  try {
    const [pinned, body] = document.querySelectorAll(".ui-grid-viewport");
    assert.ok(pinned && body);
    Object.defineProperties(pinned, { clientHeight: { value: 60 }, scrollHeight: { value: 60 } });
    Object.defineProperties(body, { clientHeight: { value: 60 }, scrollHeight: { value: 60 } });
    const cells = body.querySelectorAll("[role=gridcell]");
    cells[1].textContent = "8:00 AM";
    cells[7].textContent = "8:00";
    const page = timecardPage((read, position) => {
      const observed: unknown = runInNewContext(`(${read.toString()})(position)`, { document, window, position, HTMLElement, Event });
      return Promise.resolve(observed);
    }, { trace });
    const driver = createNewKronosTimecardDriver(() => undefined, page, manualClock(new Date("2026-08-27T18:00:00.000Z")));
    const input = { emplId: EidSchema.parse(EMPLOYEE_ID), expectedName: DISPLAY_NAME, rangeStart: "06/01/2026", rangeEnd: "06/01/2026" };
    const read = await driver.readCompensationWorkHistory(input, () => {
      trace.push("capture");
      return Promise.resolve();
    });
    assert.deepEqual(trace, ["open timecard", "close search", "read employee", "apply range", "read employee", "capture"]);
    assert.equal(read.lastDateWorked, input.rangeStart);
    assert.equal(read.lastClockInDate, input.rangeStart);
    assert.equal(read.complete, true);
  } finally {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});
