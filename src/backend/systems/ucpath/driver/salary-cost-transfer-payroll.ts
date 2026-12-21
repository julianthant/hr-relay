import type { z } from "zod";
import type { Clock } from "../../../../rules/time/clock.js";
import { SctPayrollRow, SctPayrollSnapshot } from "../../../../models/ui/ucpath-salary-cost-transfer.js";
import { SalaryCostTransferRequest } from "../../../../models/workflows/salary-cost-transfer/input.js";
import { sctUsDate, selectSctPayroll } from "../../../../rules/salary-cost-transfer/selection.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { SCT_RECIPES as ui } from "./salary-cost-transfer-recipes.js";
import { openSctPage, SCT_ACTION_MS, SCT_PROCESSING_MS, type SctPage } from "./salary-cost-transfer-page.js";

function observePayrollGrid(nodes: Element[], selectors: typeof ui.payroll) {
  const checkboxes = nodes.filter(node => node.matches(selectors.checks));
  const positions = nodes.filter(node => node.matches(selectors.positions));
  const dates = nodes.filter(node => node.matches(selectors.dates));
  const table = checkboxes[0]?.closest("table");
  if (!table || [...checkboxes, ...positions, ...dates].some(node => node.closest("table") !== table)) {
    throw new Error("SCT_SELECTION_INVALID: payroll rows do not share one grid");
  }
  const next = nodes.filter(node => node.matches(selectors.next) && node.closest("table") === table);
  const [control] = next;
  if (next.length !== 1 || !control) throw new Error("SCT_SELECTION_INVALID: payroll grid Next is missing or ambiguous");
  const { width, height } = control.getBoundingClientRect();
  if (!width || !height || getComputedStyle(control).visibility !== "visible") {
    throw new Error("SCT_SELECTION_INVALID: payroll grid Next is hidden");
  }
  if (control.getAttribute("alt") !== "Show next row (inactive button)") {
    throw new Error("SCT_SELECTION_INVALID: payroll grid Next does not prove a single page");
  }
  const rowId = (node: Element) => node.id.slice(node.id.lastIndexOf("$") + 1);
  const read = (cells: Element[]) => cells.map(node => [rowId(node), node.textContent?.trim()] as const);
  return {
    checkboxes: checkboxes.map(node => {
      if (!(node instanceof HTMLInputElement)) throw new Error("SCT_SELECTION_INVALID: payroll selection is not a checkbox");
      return { rowId: rowId(node), selected: node.checked, disabled: node.disabled };
    }),
    positions: read(positions),
    dates: read(dates),
  };
}
async function readPayrollRows(port: SctPage) {
  port.assertCurrent();
  const { next, positions: positionSelector, dates: dateSelector } = ui.payroll;
  const cellsAndNext = port.frame.locator(`${positionSelector}:visible, ${dateSelector}:visible, ${next}`);
  const { checkboxes, positions, dates } = await ui.checks(port.frame).or(cellsAndNext).evaluateAll(observePayrollGrid, ui.payroll);
  if (checkboxes.length !== positions.length || checkboxes.length !== dates.length || new Map(positions).size !== positions.length || new Map(dates).size !== dates.length) throw new Error("SCT_SELECTION_INVALID: repeated payroll cell identity");
  const positionsById = new Map(positions), datesById = new Map(dates);
  port.assertCurrent();
  return checkboxes.map(row => SctPayrollRow.parse({ ...row, positionNumber: positionsById.get(row.rowId), payEndDate: datesById.get(row.rowId) }));
}
async function employmentRecord(port: SctPage, position: string) {
  await port.click(ui.recordLookup(port.frame), "ucpath.sct.record-lookup");
  const lookup = ui.lookup(port.page), row = ui.positionRow(lookup, position);
  await port.visible(row);
  const exact = await row.evaluate((node, expected) => {
    if (!(node instanceof HTMLTableRowElement)) return false;
    const table = node.closest("table");
    const header = [...table?.rows ?? []].find(candidate => [...candidate.cells].some(cell => cell.textContent?.replace(/\s+/gu, " ").trim() === "Position Number"));
    const index = [...header?.cells ?? []].findIndex(cell => cell.textContent?.replace(/\s+/gu, " ").trim() === "Position Number");
    return index >= 0 && node.cells[index]?.textContent?.trim() === expected;
  }, position);
  if (!exact) throw new Error("SCT_SELECTION_INVALID: employment record position differs");
  const record = await port.text(ui.recordLink(row));
  await port.click(ui.recordLink(row), "ucpath.sct.record");
  await lookup.owner().waitFor({ state: "hidden", timeout: SCT_ACTION_MS });
  return record;
}
async function selectRows(port: SctPage, request: { positionNumber: string; fromDate: string; thruDate: string }) {
  await port.click(ui.columns(port.frame), "ucpath.sct.show-columns");
  await port.settled();
  let rows = await readPayrollRows(port);
  const expected = selectSctPayroll(rows, request), census = payrollCensus(rows);
  if (rows.some(row => row.selected)) {
    await port.click(ui.clear(port.frame), "ucpath.sct.deselect-all");
    await port.settled();
    rows = await readPayrollRows(port);
  }
  if (payrollCensus(rows) !== census || rows.some(row => row.selected)) throw new Error("SCT_SELECTION_INVALID: default payroll selection was not cleared");
  for (const row of expected) {
    if (!rows.find(candidate => candidate.rowId === row.rowId)?.selected) {
      await port.click(ui.checkbox(port.frame, row.rowId), "ucpath.sct.select-payroll");
      await port.settled();
      rows = await readPayrollRows(port);
    }
    if (payrollCensus(rows) !== census || rows.some(candidate => candidate.selected && candidate.positionNumber !== request.positionNumber)) throw new Error("SCT_SELECTION_INVALID: payroll changed during selection");
  }
  selectSctPayroll(rows, request, true);
  return census;
}
function payrollCensus(rows: readonly z.output<typeof SctPayrollRow>[]) {
  return canonicalJsonStringify(rows.map(({ selected: _selected, ...row }) => row));
}
export async function readSctPayroll(port: SctPage, input: z.output<typeof SalaryCostTransferRequest>, clock: Clock) {
  const request = SalaryCostTransferRequest.parse(input), fromDate = sctUsDate(request.effectiveDate), today = clock.todayLocal(), thruDate = sctUsDate(today);
  if (request.effectiveDate > today) throw new Error("SCT_SELECTION_INVALID: effective date is after today");
  await openSctPage(port);
  await ui.mode(port.frame).check({ timeout: SCT_ACTION_MS });
  await port.fill(ui.from(port.frame), fromDate);
  await port.fill(ui.thru(port.frame), thruDate);
  await port.fill(ui.employee(port.frame), request.emplId);
  const emplRecord = await employmentRecord(port, request.positionNumber);
  await port.settled();
  const fields = { fromDate, thruDate, emplId: request.emplId, emplRecord };
  await verifyFields(port, fields);
  if (await ui.checks(port.frame).count()) throw new Error("SCT_SELECTION_INVALID: stale payroll results before Search");
  await port.click(ui.search(port.frame), "ucpath.sct.search");
  await port.settled();
  await ui.checks(port.frame).first().waitFor({ state: "visible", timeout: SCT_PROCESSING_MS });
  const selection = { positionNumber: request.positionNumber, fromDate, thruDate };
  const census = await selectRows(port, selection);
  await port.settled();
  await verifyFields(port, fields);
  const rows = await readPayrollRows(port);
  if (payrollCensus(rows) !== census) throw new Error("SCT_SELECTION_INVALID: payroll changed after selection");
  selectSctPayroll(rows, selection, true);
  return SctPayrollSnapshot.parse({ request, fromDate, thruDate, emplRecord, mode: "earns-end-date", pagination: "complete", rows, observedAt: clock.now().toISOString() });
}
async function verifyFields(port: SctPage, fields: { fromDate: string; thruDate: string; emplId: string; emplRecord: string }) {
  for (const [locator, expected] of [[ui.from(port.frame), fields.fromDate], [ui.thru(port.frame), fields.thruDate],
    [ui.employee(port.frame), fields.emplId], [ui.record(port.frame), fields.emplRecord]] as const) {
    if (await port.value(locator) !== expected) throw new Error("SCT_SELECTION_INVALID: search fields changed");
  }
  if (!await ui.mode(port.frame).isChecked()) throw new Error("SCT_SELECTION_INVALID: Earns End Date mode changed");
}
