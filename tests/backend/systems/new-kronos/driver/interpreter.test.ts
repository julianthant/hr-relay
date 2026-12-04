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

const EMPLOYEE_ID = "10776990";
const DISPLAY_NAME = "Exampleperson, Timecard";
const SLAT_SELECTOR = "[role='menuitemradio']";
const APPLY_BOUNDARY_MARKER =
  "TEST BOUNDARY: Apply button intentionally unscripted for the u29 range-field seam";

/** One `Name <name> ID <eid>` row, already fully rendered — search rendering fidelity is not this seam's concern. */
const COMPLETE_SLAT_TEXT = `\n  Name  ${DISPLAY_NAME}\n  ID  ${EMPLOYEE_ID}\n`;

class FakeField {
  value: string;
  readonly selectAllSilentlyFails: boolean;
  readonly log: string[] = [];
  readonly pressSequentiallyCalls: string[] = [];
  readonly maskTransitions: Array<Readonly<{
    requested: string;
    before: string;
    afterMonth: string;
    afterDay: string;
    afterYear: string;
  }>> = [];
  private clock: ReturnType<typeof manualClock> | null = null;
  private selectionStart = 0;
  private selectionEnd = 0;

  constructor(initial: string, selectAllSilentlyFails = false) {
    if (initial.length === 0) {
      throw new Error("fake range field: WFD's Select range field must start with its non-empty default");
    }
    this.value = initial;
    this.selectAllSilentlyFails = selectAllSilentlyFails;
  }

  // Advance test time past the settle bound so wrong readback refuses without wall-clock delay.
  bindClock(clock: ReturnType<typeof manualClock>): void {
    this.clock = clock;
  }

  count(): Promise<number> {
    return Promise.resolve(1);
  }

  click(): Promise<void> {
    if (this.selectAllSilentlyFails) {
      this.selectionStart = 7;
      this.selectionEnd = 8;
    } else {
      this.selectionStart = 0;
      this.selectionEnd = 2;
    }
    return Promise.resolve();
  }

  fill(value: string): Promise<void> {
    throw new Error(
      `fake range field: fill(${JSON.stringify(value)}) is not a valid operation on WFD's masked range field`,
    );
  }

  pressSequentially(value: string): Promise<void> {
    this.log.push(`type:${value}`);
    this.pressSequentiallyCalls.push(value);
    if (!this.selectAllSilentlyFails && this.selectionStart === 0 && this.selectionEnd === 2) {
      const current = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(this.value);
      const requested = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
      if (current === null || requested === null) {
        throw new Error(
          `fake range field: masked overtype requires MM/DD/YYYY current and M/D/YYYY requested dates; `
          + `received ${JSON.stringify(this.value)} and ${JSON.stringify(value)}`,
        );
      }
      const wantedMonth = requested[1].padStart(2, "0");
      const wantedDay = requested[2].padStart(2, "0");
      const wantedYear = requested[3];
      const afterMonth = `${wantedMonth}/${current[2]}/${current[3]}`;
      const afterDay = `${wantedMonth}/${wantedDay}/${current[3]}`;
      const afterYear = `${wantedMonth}/${wantedDay}/${wantedYear}`;
      this.maskTransitions.push({ requested: value, before: this.value, afterMonth, afterDay, afterYear });
      this.value = afterYear;
    } else if (this.selectAllSilentlyFails) {
      const firstTypedDigit = /\d/u.exec(value)?.[0];
      if (firstTypedDigit === undefined) {
        throw new Error("fake range field: the silently-failed select-all case requires a typed digit");
      }

      this.value = `${this.value.slice(0, this.selectionStart)}${firstTypedDigit}${this.value.slice(this.selectionEnd)}`;
    } else {
      throw new Error(
        `fake range field: typing began from unmodeled selection ${String(this.selectionStart)}..${String(this.selectionEnd)}`,
      );
    }
    this.selectionStart = this.value.length;
    this.selectionEnd = this.value.length;
    return Promise.resolve();
  }

  press(key: string): Promise<void> {
    if (key !== "ControlOrMeta+a") {
      throw new Error(`fake range field: unexpected key ${JSON.stringify(key)}`);
    }
    this.log.push("select-all");
    return Promise.resolve();
  }

  inputValue(): Promise<string> {
    this.clock?.advanceMonotonic(600_000);
    return Promise.resolve(this.value);
  }
}

interface Handler {
  readonly count?: () => Promise<number>;
  readonly click?: () => Promise<void>;
  readonly isEnabled?: () => Promise<boolean>;
  readonly textContent?: () => Promise<string | null>;
  readonly getAttribute?: (name: string) => Promise<string | null>;
  readonly fill?: (value: string) => Promise<void>;
  readonly allTextContents?: () => Promise<readonly string[]>;
  readonly evaluateAll?: (fn: (elements: readonly unknown[], arg: unknown) => unknown, arg: unknown) => Promise<unknown>;
}

function unscripted(key: string, method: string): never {
  throw new Error(
    `fake new-kronos page: ${JSON.stringify(key)} does not implement ${method}() — this script never `
    + "anticipated that call, and a stub that hit an unexpected call must refuse rather than guess",
  );
}

function genericLocator(key: string, handler: Handler | undefined): Locator {
  const h = handler ?? {};
  const locator = {
    count: () => (h.count ? h.count() : unscripted(key, "count")),
    click: () => (h.click ? h.click() : unscripted(key, "click")),
    isEnabled: () => (h.isEnabled ? h.isEnabled() : unscripted(key, "isEnabled")),
    textContent: () => (h.textContent ? h.textContent() : unscripted(key, "textContent")),
    getAttribute: (name: string) => (h.getAttribute ? h.getAttribute(name) : unscripted(key, "getAttribute")),
    fill: (value: string) => (h.fill ? h.fill(value) : unscripted(key, "fill")),
    allTextContents: () => (h.allTextContents ? h.allTextContents() : unscripted(key, "allTextContents")),
    evaluateAll: (fn: (elements: readonly unknown[], arg: unknown) => unknown, arg: unknown) =>
      (h.evaluateAll ? h.evaluateAll(fn, arg) : unscripted(key, "evaluateAll")),
  };
  return locator as unknown as Locator;
}

/** A frame root that is simply never present: every count() is 0, nothing else is ever called on it. */
function emptyFrameRoot() {
  const empty = (key: string): Locator => genericLocator(key, { count: () => Promise.resolve(0) });
  return {
    getByRole: (role: string, options: Readonly<{ name?: string }>): Locator => empty(`role:${role}:${options.name ?? ""}`),
    getByText: (text: string): Locator => empty(`text:${text}`),
    locator: (selector: string): Locator => empty(`css:${selector}`),
  };
}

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

  /** The single search-result slat: always fully rendered, on the FIRST poll. */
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
    assert.deepEqual(startField.log, []);
    assert.deepEqual(endField.log, []);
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
        // Reaching the Apply-button marker proves start, end, and the start
        // re-proof all completed — never a "could not set" range-field refusal.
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
