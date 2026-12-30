import type { z } from "zod";
import type { Clock } from "../../../../rules/time/clock.js";
import { SctPayrollRow, SctPayrollSnapshot } from "../../../../models/ui/ucpath-salary-cost-transfer.js";
import { SalaryCostTransferRequest } from "../../../../models/workflows/salary-cost-transfer/input.js";
import { sctUsDate, selectSctPayroll } from "../../../../rules/salary-cost-transfer/selection.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { SCT_RECIPES as ui } from "./salary-cost-transfer-recipes.js";
import { openSctPage, SCT_ACTION_MS, SCT_PROCESSING_MS, type SctPage } from "./salary-cost-transfer-page.js";

type SyntheticMemberAttribute = "data-synthetic-payroll-member";
const syntheticPrevious = '[id^="OPRID$hup$img$"]';
const syntheticNextCandidates = '[id^="OPRID$hdown$img$"]';

type PagerControl = { visible: boolean; image: boolean; id: string; alt: string | null; actionable: boolean };

function assertInactivePager(controls: PagerControl[], direction: "Next" | "Previous") {
  const [control] = controls;
  const label = `SCT_SELECTION_INVALID: payroll grid ${direction}`;
  if (controls.length !== 1 || !control) throw new Error(`${label} is missing or ambiguous`);
  if (!control.visible) {
    throw new Error(`${label} is hidden`);
  }
  const slot = /^OPRID\$h(?:up|down)\$img\$(\d+)$/u.exec(control.id)?.[1];
  if (!control.image || !slot || control.actionable
    || control.alt !== `Show ${direction.toLowerCase()} row (inactive button)`) {
    throw new Error(`${label} does not prove a single page`);
  }
  return slot;
}

function observePayrollGrid(nodes: Element[], { selectors, memberAttribute, pager }: {
  selectors: typeof ui.payroll;
  memberAttribute: SyntheticMemberAttribute | undefined;
  pager: { next: string; previous: string | undefined };
}) {
  const grid = {
    visible(node: Element) {
      const { width, height } = node.getBoundingClientRect();
      return width > 0 && height > 0 && getComputedStyle(node).visibility === "visible" && !node.closest('[aria-hidden="true"]');
    },
    isMarkedMember(node: Element) { return memberAttribute !== undefined && node.hasAttribute(memberAttribute); },
    isColumnLabel(node: Element) { return node.id.endsWith("$lbl") && node.matches("thead th[scope=col], thead th[scope=col] label"); },
    slot(node: Element) { return node.id.slice(node.id.lastIndexOf("$") + 1); },
    rowIndex(node: Element) {
      const row = node.closest("tr");
      return row instanceof HTMLTableRowElement && row.closest("table") === table ? row.rowIndex : -1;
    },
    read(cells: Element[]) {
      return cells.map(node => [grid.slot(node), { rowIndex: grid.rowIndex(node), text: node.textContent?.trim() }] as const);
    },
    readPager(selector: string): PagerControl[] {
      return nodes.filter(node => node.matches(selector) && node.closest("table") === table).map(node => ({
        visible: grid.visible(node), image: node instanceof HTMLImageElement, id: node.id, alt: node.getAttribute("alt"),
        actionable: node.closest('a, button, [role="button"], [role="link"], [onclick], [tabindex], [aria-disabled="false"]') !== null,
      }));
    },
  };
  const members = nodes.filter(node => grid.isMarkedMember(node) || !grid.isColumnLabel(node));
  const checkboxes = members.filter(node => node.matches(selectors.selections) || grid.isMarkedMember(node));
  const positions = members.filter(node => node.matches(selectors.positions));
  const dates = members.filter(node => node.matches(selectors.dates));
  const fields = [...checkboxes, ...positions, ...dates];
  const table = checkboxes[0]?.closest("table");
  if (!table || fields.some(node => node.closest("table") !== table))
    throw new Error("SCT_SELECTION_INVALID: payroll rows do not share one grid");
  if (fields.some(node => !grid.visible(node)))
    throw new Error("SCT_SELECTION_INVALID: payroll member control or cell is hidden");
  return {
    nextControls: grid.readPager(pager.next),
    previousControls: pager.previous ? grid.readPager(pager.previous) : [],
    checkboxes: checkboxes.map(node => {
      if (!(node instanceof HTMLInputElement) || node.type !== "checkbox" || !node.matches(selectors.selections)) {
        throw new Error("SCT_SELECTION_INVALID: invalid payroll selection control");
      }
      return { slot: grid.slot(node), rowIndex: grid.rowIndex(node), rowId: memberAttribute && node.getAttribute(memberAttribute), selected: node.checked, disabled: node.disabled };
    }),
    positions: grid.read(positions),
    dates: grid.read(dates),
  };
}
async function readPayrollGrid(port: SctPage, memberAttribute: SyntheticMemberAttribute | undefined) {
  port.assertCurrent();
  const { next, selections, positions: positionSelector, dates: dateSelector } = ui.payroll;
  const pager = { next: memberAttribute ? syntheticNextCandidates : next, previous: memberAttribute ? syntheticPrevious : undefined };
  const gridCandidates = port.frame.locator(
    [selections, positionSelector, dateSelector, memberAttribute && `[${memberAttribute}]`, pager.next, pager.previous].filter(Boolean).join(", "),
  );
  const { checkboxes, positions, dates, nextControls, previousControls } = await gridCandidates
    .evaluateAll(observePayrollGrid, { selectors: ui.payroll, memberAttribute, pager });
  const nextSlot = assertInactivePager(nextControls, "Next");
  if (memberAttribute && nextSlot !== assertInactivePager(previousControls, "Previous")) {
    throw new Error("SCT_SELECTION_INVALID: payroll grid paging controls do not match");
  }
  return { checkboxes, positions, dates };
}
async function readPayrollRows(port: SctPage, memberAttribute: SyntheticMemberAttribute | undefined) {
  const { checkboxes, positions, dates } = await readPayrollGrid(port, memberAttribute);
  const positionsBySlot = new Map(positions), datesBySlot = new Map(dates);
  if (new Set(checkboxes.map(row => row.slot)).size !== checkboxes.length
    || positionsBySlot.size !== checkboxes.length || datesBySlot.size !== checkboxes.length
    || positionsBySlot.size !== positions.length || datesBySlot.size !== dates.length
    || checkboxes.some(({ slot }) => !/^\d+$/u.test(slot) || !positionsBySlot.has(slot) || !datesBySlot.has(slot))) {
    throw new Error("SCT_SELECTION_INVALID: payroll controls and cells do not join uniquely");
  }
  if (new Set(checkboxes.map(row => row.rowIndex)).size !== checkboxes.length
    || checkboxes.some(({ slot, rowIndex }) => rowIndex < 0
      || positionsBySlot.get(slot)?.rowIndex !== rowIndex || datesBySlot.get(slot)?.rowIndex !== rowIndex)) {
    throw new Error("SCT_SELECTION_INVALID: payroll controls and cells do not share one physical row per member");
  }
  port.assertCurrent();
  if (!memberAttribute) throw new Error("SCT_SELECTION_INVALID: UCPath payroll member identity is unverified. Selection was held.");
  if (new Set(checkboxes.map(row => row.rowId)).size !== checkboxes.length
    || checkboxes.some(row => !SctPayrollRow.shape.rowId.safeParse(row.rowId).success)) {
    throw new Error("SCT_SELECTION_INVALID: missing, invalid or duplicate payroll member key");
  }
  return checkboxes.map(({ slot, rowIndex: _rowIndex, ...row }) => SctPayrollRow.parse({
    ...row, positionNumber: positionsBySlot.get(slot)?.text, payEndDate: datesBySlot.get(slot)?.text,
  })).sort((a, b) => a.rowId.localeCompare(b.rowId, "en"));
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
async function selectRows(port: SctPage, request: { positionNumber: string; fromDate: string; thruDate: string }, memberAttribute: SyntheticMemberAttribute | undefined) {
  await port.click(ui.columns(port.frame), "ucpath.sct.show-columns");
  await port.settled();
  let rows = await readPayrollRows(port, memberAttribute);
  const expected = selectSctPayroll(rows, request), census = payrollCensus(rows);
  if (rows.some(row => row.selected)) {
    await port.click(ui.clear(port.frame), "ucpath.sct.deselect-all");
    await port.settled();
    rows = await readPayrollRows(port, memberAttribute);
  }
  if (payrollCensus(rows) !== census) throw new Error("SCT_SELECTION_INVALID: payroll membership changed after Deselect All");
  if (rows.some(row => row.selected)) throw new Error("SCT_SELECTION_INVALID: default payroll selection was not cleared");
  const selected = new Set<string>();
  for (const { rowId } of expected) {
    const checkbox = ui.checks(port.frame).and(port.frame.locator(`[${memberAttribute}="${rowId}"]`));
    await port.click(checkbox, "ucpath.sct.select-payroll");
    await port.settled();
    rows = await readPayrollRows(port, memberAttribute);
    selected.add(rowId);
    if (payrollCensus(rows) !== census || rows.some(row => row.selected !== selected.has(row.rowId))) {
      throw new Error("SCT_SELECTION_INVALID: payroll membership or selection changed during selection");
    }
  }
  selectSctPayroll(rows, request, true);
  return census;
}
function payrollCensus(rows: readonly z.output<typeof SctPayrollRow>[]) {
  return canonicalJsonStringify(rows.map(({ selected: _selected, ...row }) => row));
}
export async function readSctPayroll(port: SctPage, input: z.output<typeof SalaryCostTransferRequest>, clock: Clock, syntheticMemberAttribute?: SyntheticMemberAttribute) {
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
  const census = await selectRows(port, selection, syntheticMemberAttribute);
  await port.settled();
  await verifyFields(port, fields);
  const rows = await readPayrollRows(port, syntheticMemberAttribute);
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
