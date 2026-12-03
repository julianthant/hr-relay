
import assert from "node:assert/strict";
import { describe,it } from "vitest";
import {
MAX_GRID_SCROLL_STEPS,
readVirtualizedGrid,
type GridHarvest,
type GridScrollGeometry,
type RawTimecardGridRow,
type VirtualizedGridPort,
} from "../../../../../src/backend/systems/new-kronos/driver/grid-scroll.js";
import {
assertTimecardCoversRange,
timecardRangeCoverage,
type TimecardGridRow,
} from "../../../../../src/rules/kronos/separation-timecard.js";

const ROW_HEIGHT = 30;
const VIEWPORT_ROWS = 14;


const RANGE = Object.freeze({
  start: new Date(2026, 6, 6),
  end: new Date(2026, 7, 9),
});

function dayRows(from: Date, count: number): readonly RawTimecardGridRow[] {
  return Array.from({ length: count }, (_unused, index) => {
    const at = new Date(from.getFullYear(), from.getMonth(), from.getDate() + index);
    return Object.freeze({
      key: at.getTime(),
      month: at.getMonth() + 1,
      day: at.getDate(),
      rawDateCell: `Day ${String(at.getMonth() + 1)}/${String(at.getDate())}`,
      cells: Object.freeze([`sched-${String(index)}`, "08:00", "17:00", "", "", "", "", "", "", ""]),
    });
  });
}

interface FakeGridOptions {
  /** Every row the grid holds, in order — the answer a whole read must reach. */
  readonly rows: readonly RawTimecardGridRow[];
  /** When true the body viewport ignores writes, as a wedged grid would. */
  readonly frozen?: boolean;
  readonly frozenPaint?: boolean;
  readonly paintAfterScrollTop?: number;

  readonly stale?: Readonly<{ rows: readonly RawTimecardGridRow[]; harvests: number }>;
}


function fakeGrid(options: FakeGridOptions) {
  const canvas = options.rows.length * ROW_HEIGHT;
  const client = VIEWPORT_ROWS * ROW_HEIGHT;
  const maxScroll = Math.max(0, canvas - client);
  let scrollTop = 0;
  let harvests = 0;
  let settles = 0;
  const geometry = (): GridScrollGeometry => ({ scrollTop, scrollHeight: canvas, clientHeight: client });
  const port: VirtualizedGridPort = {
    harvest: () => {
      harvests++;
      if (options.stale !== undefined && harvests <= options.stale.harvests) {
        return Promise.resolve<GridHarvest>({ ...geometry(), rows: options.stale.rows, renderedThroughEnd: false });
      }
      const paintStuck = options.frozenPaint === true || scrollTop < (options.paintAfterScrollTop ?? 0);
      const first = paintStuck ? 0 : Math.floor(scrollTop / ROW_HEIGHT);
      return Promise.resolve<GridHarvest>({
        ...geometry(),
        rows: options.rows.slice(first, first + VIEWPORT_ROWS),
        renderedThroughEnd: first + VIEWPORT_ROWS >= options.rows.length,
      });
    },
    scrollTo: (top: number) => {
      if (options.frozen !== true) scrollTop = Math.min(maxScroll, Math.max(0, top));
      return Promise.resolve(geometry());
    },
    settle: () => { settles++; return Promise.resolve(); },
    refuse: (message: string) => new Error(`[new-kronos] ${message}`),
  };
  return {
    port,
    counters: () => ({ harvests, settles }),
    position: () => scrollTop,
  };
}

/** The grid's own shape: WFD paints whole pay periods, so the window overhangs. */
const WINDOW_ROWS = dayRows(new Date(2026, 5, 21), 56);

function coveredDays(rows: readonly RawTimecardGridRow[]): number {
  return timecardRangeCoverage(rows, RANGE).expected.length
    - timecardRangeCoverage(rows, RANGE).missing.length;
}

describe("new-kronos virtualized grid read", () => {
  it("scrolls to the end and gathers every day of the applied window", async () => {
    const grid = fakeGrid({ rows: WINDOW_ROWS });
    const read = await readVirtualizedGrid(grid.port, RANGE);

    assert.equal(timecardRangeCoverage(read.rows, RANGE).complete, true);
    assert.equal(coveredDays(read.rows), 35, "the whole 35-day window was not gathered");
    assert.ok(read.scrollSteps > 0, "a 56-row grid in a 14-row viewport needs to scroll");
    assert.ok(read.scrollSteps < MAX_GRID_SCROLL_STEPS, "the read consumed its whole step budget");
  });


  it("refuses a grid that will not scroll, naming days seen against days expected", async () => {
    const grid = fakeGrid({ rows: WINDOW_ROWS, frozen: true });
    await assert.rejects(
      readVirtualizedGrid(grid.port, RANGE),
      (error: Error) => {
        assert.match(error.message, /^\[new-kronos\] the virtualized timecard grid covers \d+ of 35 days/u);
        assert.match(error.message, /missing 07\/06\/2026/u);
        assert.match(error.message, /row\(s\) accumulated, viewport at/u);
        assert.match(error.message, /refusing to hand a truncated timecard to the fold/u);
        return true;
      },
    );
  });

  it("stops in bounded time on a wedged grid rather than scrolling forever", async () => {
    const grid = fakeGrid({ rows: WINDOW_ROWS, frozen: true });
    await assert.rejects(readVirtualizedGrid(grid.port, RANGE));
    // Three stalled steps, each polling for a repaint that never comes, plus the
    // opening read — nowhere near the 200-step cap, and never unbounded.
    assert.ok(grid.counters().harvests < 100, `wedged grid harvested ${String(grid.counters().harvests)} times`);
  });

  it("does one read and no scrolling when the opening window already covers the range", async () => {
    const narrow = Object.freeze({ start: new Date(2026, 6, 6), end: new Date(2026, 6, 10) });
    const grid = fakeGrid({ rows: dayRows(new Date(2026, 6, 6), 14) });
    const read = await readVirtualizedGrid(grid.port, narrow);
    assert.equal(read.scrollSteps, 0);
    assert.equal(timecardRangeCoverage(read.rows, narrow).complete, true);
  });

  const lastDay = new Date(2026, 6, 19);
  const continuationRange = { start: RANGE.start, end: lastDay };
  const lastDayPunch: RawTimecardGridRow = {
    key: "last-day-punch", month: 7, day: 19, rawDateCell: "",
    cells: ["", "8:00 AM", "5:00 PM", "", "", "", "", "", "", ""],
  };
  const continuedRows = [...dayRows(RANGE.start, VIEWPORT_ROWS), lastDayPunch];

  it("reads the last day's punch below an opening viewport that already covers every date", async () => {
    const grid = fakeGrid({ rows: continuedRows });
    const read = await readVirtualizedGrid(grid.port, continuationRange);
    assert.deepEqual(read.rows.filter(row => row.month === 7 && row.day === 19), continuedRows.slice(-2));
  });

  it("keeps distinct continuation rows when a later viewport starts partway through the last day", async () => {
    const continuations = Array.from({ length: VIEWPORT_ROWS + 1 }, (_, index) => ({
      ...lastDayPunch, key: `continuation-${String(index)}`, month: 0, day: 0,
    }));
    const grid = fakeGrid({ rows: [...continuedRows, ...continuations] });
    const read = await readVirtualizedGrid(grid.port, continuationRange);
    assert.deepEqual(
      read.rows.filter(row => row.key !== "last-day-punch" && row.rawDateCell === ""),
      continuations.map(row => ({ ...row, month: 7, day: 19 })),
    );
  });

  it("refuses a viewport that cannot scroll even when it already shows every date", async () => {
    const grid = fakeGrid({ rows: continuedRows, frozen: true });
    await assert.rejects(readVirtualizedGrid(grid.port, continuationRange), /PARTIAL/u);
  });

  it("refuses when the scrollbar reaches the bottom but the rendered rows stay stuck", async () => {
    const grid = fakeGrid({ rows: continuedRows, frozenPaint: true });
    await assert.rejects(readVirtualizedGrid(grid.port, continuationRange), /PARTIAL/u);
    assert.equal(grid.position(), ROW_HEIGHT);
  });

  it("refuses when a delayed repaint skips rows between the last date and the following day", async () => {
    const grid = fakeGrid({
      rows: [
        ...continuedRows, { ...lastDayPunch, key: "second-punch" },
        ...dayRows(new Date(2026, 6, 20), VIEWPORT_ROWS + 1),
      ],
      paintAfterScrollTop: ROW_HEIGHT * 16,
    });
    await assert.rejects(readVirtualizedGrid(grid.port, continuationRange), /lost overlap.*PARTIAL/u);
  });


  it("waits for the BODY to repaint onto the applied window before keeping a single row", async () => {
    const grid = fakeGrid({
      rows: WINDOW_ROWS,
      stale: { rows: dayRows(new Date(2026, 0, 12), 14), harvests: 2 },
    });
    const read = await readVirtualizedGrid(grid.port, RANGE);
    assert.equal(timecardRangeCoverage(read.rows, RANGE).complete, true);
    assert.equal(coveredDays(read.rows), 35);

    assert.equal(read.rows.some((row) => row.month === 1), false, "a January row was kept");
  });

  it("refuses by name when the body never repaints, naming the period it is still showing", async () => {
    const grid = fakeGrid({
      rows: WINDOW_ROWS,
      stale: { rows: dayRows(new Date(2026, 0, 12), 14), harvests: 10_000 },
    });
    await assert.rejects(
      readVirtualizedGrid(grid.port, RANGE),
      (error: Error) => {
        assert.match(error.message, /never repainted onto the applied window after 50 poll\(s\)/u);
        assert.match(error.message, /dated 1\/12, 1\/13/u);
        assert.match(error.message, /attribute another period's punches to this separation/u);
        return true;
      },
    );
  });


  it("refuses a grid that changes period mid-read", async () => {
    const rows = [...WINDOW_ROWS];
    let harvests = 0;
    const port: VirtualizedGridPort = {
      harvest: () => {
        harvests++;
        return Promise.resolve<GridHarvest>({
          scrollTop: 0,
          scrollHeight: rows.length * ROW_HEIGHT,
          clientHeight: VIEWPORT_ROWS * ROW_HEIGHT,
          renderedThroughEnd: false,
          rows: harvests <= 1 ? rows.slice(0, VIEWPORT_ROWS) : dayRows(new Date(2026, 0, 12), VIEWPORT_ROWS),
        });
      },
      scrollTo: () => Promise.resolve({
        scrollTop: 0, scrollHeight: rows.length * ROW_HEIGHT, clientHeight: VIEWPORT_ROWS * ROW_HEIGHT,
      }),
      settle: () => Promise.resolve(),
      refuse: (message: string) => new Error(`[new-kronos] ${message}`),
    };
    await assert.rejects(
      readVirtualizedGrid(port, RANGE),
      /rendered 1\/12, .* while showing the applied window .* changed period mid-read/su,
    );
  });


  it("agrees with the fold's own coverage refusal", async () => {
    const grid = fakeGrid({ rows: WINDOW_ROWS });
    const read = await readVirtualizedGrid(grid.port, RANGE);
    const projected: TimecardGridRow[] = read.rows.map((row) => ({
      month: row.month,
      day: row.day,
      rawDateCell: row.rawDateCell,
      schedule: "", punchIn: "", punchOut: "", transfer: "", payCode: "",
      amount: "", shift: "", daily: "", period: "", absence: "",
    }));
    assert.doesNotThrow(() => { assertTimecardCoversRange(projected, RANGE); });
    assert.throws(
      () => { assertTimecardCoversRange(projected.slice(0, 6), RANGE); },
      /timecard grid read covers \d+ of 35 days/u,
    );
  });
});
