import type { Page } from "playwright";
import { resolveTimecardColumns, type TimecardGridRow } from "../../../../rules/kronos/separation-timecard.js";
import type { TimecardDateRange } from "../../../../rules/time/timecard-period.js";
import { readVirtualizedGrid, type RawTimecardGridRow } from "./grid-scroll.js";

interface ReadGridInputs {
  readonly applied: TimecardDateRange;
  readonly assertCurrent: () => void;
  readonly page: Page;
  readonly tick: (ms: number) => Promise<void>;
  readonly POLL_INTERVAL_MS: number;
  readonly NewKronosDriverError: new (message: string) => Error;
  readonly NewKronosRowPairingError: new (message: string) => Error;
}

export const readGrid = async ({
  applied, assertCurrent, page, tick, POLL_INTERVAL_MS, NewKronosDriverError, NewKronosRowPairingError,
}: ReadGridInputs): Promise<{
  rows: TimecardGridRow[];
  headers: string[];
  scrollSteps: number;
}> => {
  // Keep page callbacks anonymous and small; tsx helper bindings are unavailable inside page evaluation.
  const harvestOnce = async () => {
    assertCurrent();
    const { dateRows, dataRows, ...windowState } = await page.evaluate(() => {
      const viewports = [...document.querySelectorAll(".ui-grid-viewport")];
      const dateViewport = viewports[0];
      const dataViewport = viewports[viewports.length - 1];
      if (dateViewport === undefined || dataViewport === undefined || viewports.length < 2) {
        return {
          dateRows: [], dataRows: [], headers: [], viewportCount: viewports.length,
          scrollTop: 0, scrollHeight: 0, clientHeight: 0, renderedThroughEnd: false,
        };
      }
      const angular = "angular" in window ? window.angular : undefined;
      // The panes share the logical GridRow uid, which is unavailable here without AngularJS debug scope.
      const rowIdentity = {
        key(element: Element): string | number | null {
          if (typeof angular !== "object" || angular === null
            || !("element" in angular) || typeof angular.element !== "function") return null;
          const wrapped: unknown = Reflect.apply(angular.element, angular, [element]);
          if (typeof wrapped !== "object" || wrapped === null
            || !("isolateScope" in wrapped) || typeof wrapped.isolateScope !== "function") return null;
          const scope: unknown = Reflect.apply(wrapped.isolateScope, wrapped, []);
          if (typeof scope !== "object" || scope === null || !("row" in scope)) return null;
          const row = scope.row;
          if (typeof row !== "object" || row === null || !("uid" in row)) return null;
          const uid = row.uid;
          if (typeof uid === "string" && uid.trim() !== "") return uid;
          return typeof uid === "number" && Number.isSafeInteger(uid) ? uid : null;
        },
      };
      // Read headers only from the data container; pinned headers would duplicate column names.
      const container = dataViewport.closest(".ui-grid-render-container");
      const headers = (container === null ? [] : [...container.querySelectorAll(".ui-grid-header-cell")])
        .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
        .filter((text) => text.length > 0 && text !== ".");
      const dataRows = [...dataViewport.querySelectorAll("[role=row]")];
      const { scrollTop, scrollHeight, clientHeight, clientTop } = dataViewport;
      const bottom = dataViewport.getBoundingClientRect().top + clientTop + clientHeight;
      // Scroll position updates before virtualized rows repaint.
      const renderedThroughEnd = clientHeight > 0 && scrollTop + clientHeight >= scrollHeight - 1
        && (scrollHeight <= clientHeight || dataRows.some(row => row.getBoundingClientRect().bottom >= bottom - 1));
      return {
        dateRows: [...dateViewport.querySelectorAll("[role=row]")].map(row => ({
          key: rowIdentity.key(row), label: row.textContent,
        })),
        dataRows: dataRows.map(row => ({
          key: rowIdentity.key(row),
          cells: [...row.querySelectorAll("[role=gridcell]")]
            .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim()),
        })),
        headers,
        viewportCount: viewports.length,
        scrollTop, scrollHeight, clientHeight, renderedThroughEnd,
      };
    });
    assertCurrent();

    if (dateRows.length !== dataRows.length) {
      throw new NewKronosRowPairingError(
        `the timecard grid has unaligned date/data row counts ${String(dateRows.length)}/${String(dataRows.length)} `
        + "— refusing an incomplete row window",
      );
    }
    const dataByKey = new Map<string | number, readonly string[]>();
    for (const { key, cells } of dataRows) {
      if (key === null || dataByKey.has(key)) {
        throw new NewKronosRowPairingError("unpaired timecard row keys: missing or duplicate GridRow uid in the data pane");
      }
      dataByKey.set(key, cells);
    }
    const rows: RawTimecardGridRow[] = [];
    let month = 0;
    let day = 0;
    for (const { key, label: rawLabel } of dateRows) {
      const cells = key === null ? undefined : dataByKey.get(key);
      if (key === null || cells === undefined) {
        throw new NewKronosRowPairingError("unpaired timecard row keys: missing, duplicate or unmatched GridRow uid in the date pane");
      }
      if (rawLabel === null) throw new NewKronosRowPairingError("timecard date row has no text content");
      dataByKey.delete(key);
      const label = rawLabel.replace(/\s+/g, " ").trim();
      const match = /([A-Za-z]{3})\s+(\d{1,2})\/(\d{1,2})/.exec(label);
      if (match !== null) {
        month = Number(match[2]);
        day = Number(match[3]);
      }
      rows.push({ key, month, day, rawDateCell: match === null ? "" : label, cells });
    }
    return { ...windowState, rows };
  };

  // Scroll each grid viewport, but read the data body; pinned regions can share the scroll control.
  const scrollGridTo = async (top: number): Promise<{
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  }> => {
    assertCurrent();
    const result = await page.evaluate((position: number) => {
    const viewports = [...document.querySelectorAll(".ui-grid-viewport")];
    for (const viewport of viewports) viewport.scrollTop = Math.max(0, position);
    const driver = viewports[viewports.length - 1];
    return driver === undefined
      ? { scrollTop: -1, scrollHeight: -1, clientHeight: -1 }
      : {
        scrollTop: driver.scrollTop,
        scrollHeight: driver.scrollHeight,
        clientHeight: driver.clientHeight,
      };
  }, top);
    assertCurrent();
    return result;
  };

  assertCurrent();
  const opening = await harvestOnce();
  const headers = opening.headers;
  if (opening.viewportCount < 2) {
    throw new NewKronosDriverError(
      `the timecard grid rendered ${String(opening.viewportCount)} viewports, expected the pinned date `
      + "column plus the data column — the timecard did not load",
    );
  }
  const validateHarvest = (harvest: Awaited<ReturnType<typeof harvestOnce>>): void => {
    if (harvest.viewportCount < 2) {
      throw new NewKronosDriverError("the timecard grid lost its date or data viewport during repaint");
    }
    if (harvest.headers.length !== headers.length
      || harvest.headers.some((header, index) => header !== headers[index])) {
      throw new NewKronosDriverError("the timecard grid headers changed during repaint — refusing a changed column mapping");
    }
    for (const row of harvest.rows) {
      if (row.cells.length !== headers.length) {
        throw new NewKronosDriverError(
          `the timecard grid row ${String(row.month)}/${String(row.day)} renders ${String(row.cells.length)} cell(s) against `
          + `${String(headers.length)} data header(s) — refusing a missing or truncated data row`,
        );
      }
    }
  };
  validateHarvest(opening);
  const columns = resolveTimecardColumns(headers);
  const cellAt = (cells: readonly string[], column: keyof typeof columns): string =>
    cells[columns[column]] ?? "";
  assertCurrent();
  const read = await readVirtualizedGrid(
    {
      harvest: async () => {
        assertCurrent();
        const harvest = await harvestOnce();
        validateHarvest(harvest);
        assertCurrent();
        return harvest;
      },
      scrollTo: scrollGridTo,
      settle: async () => {
        assertCurrent();
        await tick(POLL_INTERVAL_MS);
        assertCurrent();
      },
      refuse: (message: string) => new NewKronosDriverError(message),
    },
    applied,
  );
  const rows: TimecardGridRow[] = read.rows.map((row: RawTimecardGridRow) => ({
    month: row.month,
    day: row.day,
    rawDateCell: row.rawDateCell,
    schedule: cellAt(row.cells, "Schedule"),
    punchIn: cellAt(row.cells, "In"),
    punchOut: cellAt(row.cells, "Out"),
    transfer: cellAt(row.cells, "Transfer"),
    payCode: cellAt(row.cells, "Pay code"),
    amount: cellAt(row.cells, "Amount"),
    shift: cellAt(row.cells, "Shift"),
    daily: cellAt(row.cells, "Daily"),
    period: cellAt(row.cells, "Period"),
    absence: cellAt(row.cells, "Absence"),
  }));
  assertCurrent();
  return { rows, headers: [...headers], scrollSteps: read.scrollSteps };
};
