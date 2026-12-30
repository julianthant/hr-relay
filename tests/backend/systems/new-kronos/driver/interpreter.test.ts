// @vitest-environment jsdom
import assert from "node:assert/strict";
import { type Locator, type Page } from "playwright";
import { describe, it, vi } from "vitest";
import { buildNodeFailureRecord } from "../../../../../src/backend/runtime/execution/run-failure.js";
import { createNewKronosTimecardDriver } from "../../../../../src/backend/systems/new-kronos/driver/interpreter.js";
import { readSeparationTimecardTask } from "../../../../../src/backend/systems/new-kronos/tasks/read-separation-timecard.js";
import { projectFailureForOperator } from "../../../../../src/models/trust/failure.js";
import { NEW_KRONOS_SEARCH_QUERY_LABEL } from "../../../../../src/models/ui/new-kronos-timecard.js";
import { NodeIdSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { TaskError } from "../../../../../src/workflow-kit/errors.js";
import { taskFailer } from "../../../../../src/workflow-kit/task.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { FakeField, emptyFrameRoot, genericLocator, unscripted, type Handler } from "./interpreter-locators.js";

const EMPLOYEE_ID = "10776990";
const DISPLAY_NAME = "Exampleperson, Timecard";
const SLAT_SELECTOR = "[role='menuitemradio']";
const APPLY_BOUNDARY_MARKER =
  "TEST BOUNDARY: Apply button intentionally unscripted for the u29 range-field seam";

const COMPLETE_SLAT_TEXT = `\n  Name  ${DISPLAY_NAME}\n  ID  ${EMPLOYEE_ID}\n`;

interface Script {
  readonly startField: FakeField;
  readonly endField: FakeField;
  readonly observedEmployeeId?: string;
  readonly recordTimecardAccess?: (surface: "range" | "grid") => void;
  readonly virtualizedGrid?: boolean;
  readonly gridHarvests?: readonly Readonly<{
    debugInfoEnabled?: boolean;
    headers: readonly string[];
    dateRows: readonly Readonly<{ key: string; label: string }>[];
    dataRows: readonly Readonly<{ key: string; cells: readonly string[] }>[];
  }>[];
}

function fakeTimecardPage(script: Script, clock: ReturnType<typeof manualClock>): Page {
  script.startField.bindClock(clock);
  script.endField.bindClock(clock);
  let selectionRegistered = false;
  let harvestIndex = 0;
  let scrollTop = 0;
  const fieldFor = (key: string): FakeField | undefined => {
    if (key === "css:#startDateTimeInput") return script.startField;
    if (key === "css:#endDateTimeInput") return script.endField;
    return undefined;
  };
  const handlers = new Map<string, Handler>([
    ["role:button:Employee Search", { count: () => Promise.resolve(1), click: () => Promise.resolve() }],
    [`role:textbox:${NEW_KRONOS_SEARCH_QUERY_LABEL}`, {
      count: () => Promise.resolve(1),
      fill: () => Promise.resolve(),
    }],
    ["role:button:Search", { count: () => Promise.resolve(1), click: () => Promise.resolve() }],
    ["role:button:Employee Search Close", { count: () => Promise.resolve(0) }],
    ["css:p.totals-counter", {
      allTextContents: () => Promise.resolve(selectionRegistered ? ["Total [1]", "Selected [1]"] : ["Total [1]", "Selected [0]"]),
    }],
    ["css:#goToDropdownButton", {
      count: () => Promise.resolve(1),
      isEnabled: () => Promise.resolve(selectionRegistered),
      click: () => Promise.resolve(),
    }],
    ["role:option:Timecard", { count: () => Promise.resolve(1), click: () => Promise.resolve() }],
    ["css:.emp-nav-id", {
      count: () => Promise.resolve(1), textContent: () => Promise.resolve(script.observedEmployeeId ?? EMPLOYEE_ID),
    }],
    ["css:#combo_inptxt", { count: () => Promise.resolve(1), getAttribute: () => Promise.resolve(DISPLAY_NAME) }],
    ["css:button.select-timeframe-button", {
      count: () => Promise.resolve(1),
      click: () => { script.recordTimecardAccess?.("range"); return Promise.resolve(); },
    }],
    ["role:button:Select range", { count: () => Promise.resolve(1), click: () => Promise.resolve() }],
    ["css:#_timeFrame", { count: () => Promise.resolve(1), textContent: () => Promise.resolve("06/01/2026 - 06/02/2026") }],
    ["role:button:Apply", {
      count: () => Promise.resolve(1),
      click: () => { if (script.gridHarvests === undefined) throw new Error(APPLY_BOUNDARY_MARKER); return Promise.resolve(); },
    }],
  ]);
  const slatLocator = (): Locator => {
    const base = genericLocator(`css:${SLAT_SELECTOR}`, {
      count: () => Promise.resolve(1),
      evaluateAll: (fn, arg) => Promise.resolve(fn([{
        getAttribute: (name: string): string | null => (name === "aria-label" ? null : null),
        textContent: COMPLETE_SLAT_TEXT,
        querySelector: () => ({}),
      }], arg)),
    });
    const slat = {
      ...base,
      nth: (): Locator => slat,
      getByRole: (role: string, options: Readonly<{ name?: string }>): Locator => {
        if (role !== "checkbox" || options.name !== "Select Item") {
          unscripted(`slat.getByRole(${role})`, "getByRole");
        }
        return {
          check: () => { selectionRegistered = true; return Promise.resolve(); },
        } as unknown as Locator;
      },
    } as unknown as Locator;
    return slat;
  };
  const fieldLocator = (key: string): Locator => {
    const field = fieldFor(key);
    if (field === undefined) unscripted(key, "resolve");
    return {
      count: () => field.count(),
      click: () => field.click(),
      fill: (value: string) => field.fill(value),
      pressSequentially: (value: string) => field.pressSequentially(value),
      inputValue: () => field.inputValue(),
      press: (key: string) => field.press(key),
    } as unknown as Locator;
  };
  const rootSurface = () => ({
    getByRole: (role: string, options: Readonly<{ name?: string }>): Locator => {
      const key = `role:${role}:${options.name ?? ""}`;
      if (role === "option" && options.name === "Timecard") return genericLocator(key, handlers.get(key));
      if (role === "button" || role === "textbox") return genericLocator(key, handlers.get(key));
      unscripted(key, "getByRole");
    },
    getByText: (text: string): Locator => unscripted(`text:${text}`, "getByText"),
    locator: (selector: string): Locator => {
      const key = `css:${selector}`;
      if (selector === SLAT_SELECTOR) return slatLocator();
      if (selector === "#startDateTimeInput" || selector === "#endDateTimeInput") return fieldLocator(key);
      return genericLocator(key, handlers.get(key));
    },
  });
  const page = {
    ...rootSurface(),
    frameLocator: () => emptyFrameRoot(),
    url: () => "https://ucsd-sso.prd.mykronos.com/wfd/timekeeping#/timecard",
    evaluate: (fn: () => unknown, position?: number) => {
      script.recordTimecardAccess?.("grid");
      const scrollHeight = script.virtualizedGrid === true ? 90 : 60;
      if (position !== undefined) {
        scrollTop = Math.min(position, scrollHeight - 60);
        return Promise.resolve({ scrollTop, scrollHeight, clientHeight: 60 });
      }
      const harvest = script.gridHarvests?.[Math.min(harvestIndex++, script.gridHarvests.length - 1)];
      if (harvest === undefined) throw new Error("unscripted grid harvest");
      document.body.innerHTML = `
        <div class="ui-grid-viewport">
          ${harvest.dateRows.map(row => `<div role="row" data-key="${row.key}">${row.label}</div>`).join("")}
        </div>
        <div class="ui-grid-render-container">
          ${harvest.headers.map(header => `<div class="ui-grid-header-cell">${header}</div>`).join("")}
          <div class="ui-grid-viewport">
            ${harvest.dataRows.map(row => `<div role="row" data-key="${row.key}">
              ${row.cells.map(cell => `<div role="gridcell">${cell}</div>`).join("")}
            </div>`).join("")}
          </div>
        </div>`;
      const viewport = document.querySelectorAll(".ui-grid-viewport")[1];
      assert.ok(viewport);
      Object.defineProperties(viewport, {
        clientHeight: { value: 60 }, scrollHeight: { value: scrollHeight }, scrollTop: { value: scrollTop },
      });
      const lastRow = viewport.querySelector("[role=row]:last-child");
      if (lastRow !== null) {
        lastRow.getBoundingClientRect = () => new DOMRect(0, 0, 100, harvest.dataRows.length * 30 - scrollTop);
      }
      vi.stubGlobal("angular", {
        element: (element: Element) => ({
          isolateScope: () => harvest.debugInfoEnabled === false
            ? undefined
            : { row: { uid: element.getAttribute("data-key") } },
        }),
      });
      try {
        return Promise.resolve(fn());
      } finally {
        document.body.replaceChildren();
        vi.unstubAllGlobals();
      }
    },
  };
  return page as unknown as Page;
}

function scriptedTimecardDriver(script: Script) {
  const clock = manualClock(new Date("2026-08-27T18:00:00.000Z"));
  const page = fakeTimecardPage(script, clock);
  return createNewKronosTimecardDriver(() => undefined, page, clock);
}

function driveTimecardRead(script: Script) {
  return scriptedTimecardDriver(script).readSeparationTimecard({
    employeeId: EMPLOYEE_ID,
    rangeStart: "6/1/2026",
    rangeEnd: script.gridHarvests === undefined ? "8/12/2026" : "6/2/2026",
  });
}

describe("timecard grid structural completeness", () => {
  const headers = ["Schedule", "In", "Out", "Transfer", "Pay code", "Amount", "Shift", "Daily", "Period", "Absence"];
  const dateRows = [{ key: "day-1", label: "Mon 6/1" }, { key: "day-2", label: "Tue 6/2" }];
  const punches = ["", "8:00 AM", "5:00 PM", "", "", "", "", "", "", ""];
  const empty = ["", "", "", "", "", "", "", "", "", ""];
  const readGrid = (...gridHarvests: NonNullable<Script["gridHarvests"]>) => driveTimecardRead({
    startField: new FakeField("08/27/2026"), endField: new FakeField("08/27/2026"), gridHarvests,
  });
  it("rejects a malformed date beside an In punch instead of carrying forward the preceding day", async () => {
    const dataRows = [{ key: "day-1", cells: empty }, { key: "day-2", cells: punches }];
    await assert.rejects(readGrid({ headers, dateRows: [dateRows[0], { key: "day-2", label: "Tue 6/2 or 6/3" }], dataRows }),
      /Ambiguous timecard date/u);
  });

  it("refuses equal-sized panes shifted by one row before attributing a punch to the previous day", async () => {
    const dataRows = [{ key: "day-2", cells: punches }, { key: "day-3", cells: empty }];
    await assert.rejects(readGrid({ headers, dateRows, dataRows }), /unpaired timecard row keys/u);
  });

  it("reports a wrong timecard subject before opening the range or reading an unreadable grid", async () => {
    const startField = new FakeField("08/27/2026");
    const endField = new FakeField("08/27/2026");
    const accessed: Array<"range" | "grid"> = [];
    const { contract, impl } = readSeparationTimecardTask;
    const run = impl.run({
      input: contract.input.parse({ emplId: EMPLOYEE_ID, rangeStart: "6/1/2026", rangeEnd: "6/2/2026" }),
      ctx: {
        driver: scriptedTimecardDriver({
          startField, endField, observedEmployeeId: "10000002",
          recordTimecardAccess: surface => { accessed.push(surface); },
          gridHarvests: [{ headers, dateRows, dataRows: [{ key: "day-1", cells: punches }] }],
        }),
        signal: new AbortController().signal,
        log: { info() {}, warn() {}, debug() {} },
        fail: taskFailer(contract),
        recordData: () => assert.fail("a wrong-subject timecard must not record output evidence"),
        captureScreenshot: async () => undefined,
      },
    });
    await assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof TaskError);
      assert.equal(error.code, "subject-mismatch");
      assert.equal(error.subject, EMPLOYEE_ID);
      return true;
    });
    assert.deepEqual(accessed, []);
    assert.deepEqual(startField.pressSequentiallyCalls, []);
    assert.deepEqual(endField.pressSequentiallyCalls, []);
    assert.deepEqual(startField.log, []);
    assert.deepEqual(endField.log, []);
  });

  it("withholds Work-Study evidence for a partial In column while retaining separation punches", async () => {
    const dataRows = [{ key: "day-1", cells: ["", "Loading…", ...empty.slice(2)] }, { key: "day-2", cells: punches }];
    const read = await readGrid({ headers, dateRows, dataRows });
    assert.equal(read.grid.daysCovered, 2);
    assert.deepEqual(read.grid.punchDates, ["06/02/2026"]);
    assert.equal(read.grid.inPunchDates, undefined);
    const complete = await readGrid({ headers, dateRows, dataRows: [{ key: "day-1", cells: empty }, dataRows[1]] });
    assert.deepEqual(complete.grid.inPunchDates, ["06/02/2026"]);
  });
  it.each([false, true])("keeps a last-day punch when the data pane rotates (virtualized: %s)", async virtualizedGrid => {
    const dataRows = dateRows.map(({ key }) => ({ key, cells: empty }));
    const opening = { headers, dateRows, dataRows };
    const continuation = { key: "day-2-continuation", cells: punches };
    const ordered = {
      headers, dateRows: [...dateRows, { key: continuation.key, label: "" }], dataRows: [...dataRows, continuation],
    };
    const rotated = { ...ordered, dataRows: [continuation, ...dataRows] };
    const read = await driveTimecardRead({
      startField: new FakeField("08/27/2026"), endField: new FakeField("08/27/2026"),
      virtualizedGrid,
      gridHarvests: virtualizedGrid ? [opening, opening, opening, rotated] : [ordered, rotated],
    });
    assert.deepEqual(read.grid.punchDates, ["06/02/2026"]);
    assert.deepEqual(read.grid.inPunchDates, ["06/02/2026"]);
    assert.equal(read.grid.lastPunchDate, "06/02/2026");
    assert.equal(read.grid.populatedRows, 1);
  });

  it("projects manual-date guidance for a protected run when aligned panes lack row keys", async () => {
    const dataRows = [{ key: "day-1", cells: empty }, { key: "day-2", cells: punches }];
    const { contract, impl } = readSeparationTimecardTask;
    const run = impl.run({
      input: contract.input.parse({ emplId: EMPLOYEE_ID, rangeStart: "6/1/2026", rangeEnd: "6/2/2026" }),
      ctx: {
        driver: scriptedTimecardDriver({
          startField: new FakeField("08/27/2026"), endField: new FakeField("08/27/2026"),
          gridHarvests: [{ headers, dateRows, dataRows, debugInfoEnabled: false }],
        }),
        signal: new AbortController().signal,
        log: { info() {}, warn() {}, debug() {} },
        fail: taskFailer(contract),
        recordData: () => assert.fail("an unpaired timecard must not record output evidence"),
        captureScreenshot: async () => undefined,
      },
    });
    await assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof TaskError);
      assert.equal(error.code, "timecard-unreadable");
      assert.match(error.message, /unpaired timecard row keys/u);
      const failure = projectFailureForOperator(buildNodeFailureRecord({
        run: { ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, workflow: "separations" } },
        writes: [], failureId: "10000000-0000-4000-8000-000000000004", nodeId: NodeIdSchema.parse("timecard"),
        taskId: contract.id, error, occurredAt: "2026-08-27T18:00:00.000Z",
      }), true);
      assert.equal(failure.code, "TIMECARD_UNREADABLE");
      assert.equal(failure.summary, "Kronos could not verify the timecard. Enter the separation dates by hand.");
      assert.equal(failure.remediation[0]?.message, failure.summary);
      return true;
    });
  });

  it.each(["", "day-1"])("refuses a missing or repeated data row key (%j)", async key => {
    const dataRows = [{ key: "day-1", cells: empty }, { key, cells: punches }];
    await assert.rejects(readGrid({ headers, dateRows, dataRows }), /unpaired timecard row keys/u);
  });

  for (const cells of [[], ["", "08:00"]]) {
    it(`refuses a later date row with ${String(cells.length)} data cells`, async () => {
      const dataRows = [{ key: "day-1", cells: punches }];
      if (cells.length > 0) dataRows.push({ key: "day-2", cells });
      await assert.rejects(readGrid({ headers, dateRows, dataRows }), /date\/data row counts|cell\(s\) against/u);
    });
  }
  it("refuses headers that change on a grid repaint", async () => {
    const dataRows = [{ key: "day-1", cells: punches }, { key: "day-2", cells: empty }];
    const opening = { headers, dateRows, dataRows };
    const repaint = { ...opening, headers: ["In", "Schedule", ...headers.slice(2)] };
    await assert.rejects(readGrid(opening, repaint), /headers changed/u);
  });
});

describe("setRangeField — only the final calendar-day read-back proves the masked overtype (u29)", () => {
  it("types the start/end/start re-proof through the whole public visit", async () => {
    const startField = new FakeField("08/27/2026");
    const endField = new FakeField("08/27/2026");

    await assert.rejects(
      driveTimecardRead({ startField, endField }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, APPLY_BOUNDARY_MARKER);
        return true;
      },
    );

    assert.equal(startField.value, "06/01/2026", "the start field settles on exactly the wanted calendar day");
    assert.equal(endField.value, "08/12/2026", "the end field settles on exactly the wanted calendar day");
    assert.deepEqual(startField.maskTransitions, [
      {
        requested: "6/1/2026",
        before: "08/27/2026",
        afterMonth: "06/27/2026",
        afterDay: "06/01/2026",
        afterYear: "06/01/2026",
      },
      {
        requested: "6/1/2026",
        before: "06/01/2026",
        afterMonth: "06/01/2026",
        afterDay: "06/01/2026",
        afterYear: "06/01/2026",
      },
    ], "the live 0..2 mask path sets start and then re-proves it after end");
    assert.deepEqual(endField.maskTransitions, [{
      requested: "8/12/2026",
      before: "08/27/2026",
      afterMonth: "08/27/2026",
      afterDay: "08/12/2026",
      afterYear: "08/12/2026",
    }]);
    assert.deepEqual(
      startField.log,
      ["select-all", "type:6/1/2026", "select-all", "type:6/1/2026"],
      "the start field is set once and then re-proved after the end field",
    );
    assert.deepEqual(endField.log, ["select-all", "type:8/12/2026"]);
  });

  it("refuses a silently failed select-all by the final read-back with its prior value", async () => {
    const startField = new FakeField("11/20/2026", true);
    const endField = new FakeField("11/20/2026");

    await assert.rejects(
      driveTimecardRead({ startField, endField }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "NewKronosDriverError");
        assert.equal(
          error.message,
          "[new-kronos] could not set the timecard start date to 6/1/2026 — prior value "
          + '"11/20/2026"; the field last read "11/20/2626" after 8000ms; '
          + "refusing to apply a wrong timecard window",
        );
        return true;
      },
    );

    assert.deepEqual(startField.pressSequentiallyCalls, ["6/1/2026"]);
    assert.equal(endField.pressSequentiallyCalls.length, 0, "the final start refusal stops before the end field");
  });
});
