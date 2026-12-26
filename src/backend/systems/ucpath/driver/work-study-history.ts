import type { Page } from "playwright";
import type { UcpathPayPathWorkStudyTarget } from "../../../../models/ui/ucpath-paypath.js";
import { requireEpoch } from "../../../../rules/time/separation-calendar.js";
import { createPlaywrightWorkforceJobSummaryPage, FrozenGridSchema, pairJobSummaryGrid, type FrozenGrid } from "./workforce-job-summary-operation.js";
import { sameRows } from "./workforce-job-grid.js";
import { UCPATH_WORKFORCE_JOB_SUMMARY_UI as ui } from "./workforce-job-summary-ui-registry.js";

function actionOf(cells: string[], row: string[]) {
  const [identity, action, ...rest] = cells;
  if (rest.length !== 3 && !(rest.length === 4 && rest[3] === "")) return;
  if (identity !== JSON.stringify(row)) return;
  if (action === "Hire" || action === "Rehire") return action;
}

export function latestHire(history: FrozenGrid, job: FrozenGrid, record: string) {
  if (!sameRows(history.left, job.left) || history.left.length !== history.right.length) return;
  const keys = new Set<string>();
  let latest: string | undefined;
  for (const [index, row] of history.left.entries()) {
    const [, id, date, sequence] = row;
    const action = actionOf(history.right[index], row);
    if (!id || !date || !sequence || !/^\d+$/u.test(sequence) || !action) return;
    const key = JSON.stringify([id, date, Number(sequence)]);
    if (keys.has(key)) return;
    keys.add(key);
    if (id !== record || action !== "Hire") continue;
    const at = requireEpoch(date, "Hire row");
    if (latest === undefined || at > requireEpoch(latest, "Hire row")) latest = date;
  }
  return latest;
}

async function readHistoryGrid(page: Page) {
  return page.evaluate(({ left, right }) => {
    const targets = new Map<string, Element | null>();
    for (const element of document.querySelectorAll("[id]")) {
      targets.set(element.id, targets.has(element.id) ? null : element);
    }
    const frozen = targets.get(left);
    const actions = targets.get(right);
    if (!(frozen instanceof HTMLTableElement) || !(actions instanceof HTMLTableElement)) return;
    const headers = Array.from(document.querySelectorAll("th, [role=columnheader]"))
      .filter(cell => cell.textContent?.trim() === "Action");
    const [header] = headers;
    if (headers.length !== 1 || !(header instanceof HTMLTableCellElement) || !header.id) return;
    if (targets.get(header.id) !== header || header.cellIndex !== 0 || header.colSpan !== 1) return;
    const rows = Array.from(frozen.rows);
    const keys = rows.map(row => Array.from(row.cells, cell => cell.innerText.trim()));
    const linked = Array.from(actions.rows, (row, index) => {
      const label = row.getAttribute("aria-labelledby");
      if (!label || !rows[index] || targets.get(label) !== rows[index]) return [];
      const marked = Array.from(row.cells).filter(cell => cell.headers.split(/\s+/u).includes(header.id));
      if (marked.length !== 1 || marked[0].cellIndex !== header.cellIndex) return [];
      if (marked[0].headers !== header.id || marked[0].colSpan !== 1 || marked[0].rowSpan !== 1) return [];
      return [JSON.stringify(keys[index]), ...Array.from(row.cells, cell => cell.innerText.trim())];
    });
    return { left: keys, right: linked };
  }, { left: ui.frozenLeftTableId, right: ui.frozenRightTableId });
}

export async function readHireHistory(assertCurrent: () => void, page: Page, target: UcpathPayPathWorkStudyTarget) {
  const port = createPlaywrightWorkforceJobSummaryPage(assertCurrent, page);
  const hit = await port.search(target.emplId);
  if (!target.emplRecord || hit.kind === "not-found") return;
  if (hit.kind === "grid") {
    const rows = hit.rows.filter(row => row.emplRecord === target.emplRecord);
    if (rows.length !== 1 || !rows[0]) return;
    await port.drill(rows[0].rowIndex);
  }
  const detail = await port.readDetail();
  if (detail.displayedEid !== target.emplId || detail.displayedName !== target.expectedName) return;
  const jobs = pairJobSummaryGrid(detail.workLocation, detail.jobInformation);
  if (!jobs.some(row => row.emplRecord === target.emplRecord && row.workLocation[0] === target.positionNumber)) return;
  assertCurrent();
  await ui.generalTab(page).click({ timeout: 30_000 });
  assertCurrent();
  await ui.actionHeader(page).waitFor({ state: "visible", timeout: 10_000 });
  assertCurrent();
  const grid = await readHistoryGrid(page);
  assertCurrent();
  if (!grid) return;
  const range = (await ui.historyRange(page).innerText({ timeout: 5_000 })).trim();
  assertCurrent();
  const total = String(grid.left.length);
  if (range !== "1-" + total + " of " + total && !(total === "1" && range === "1 of 1")) return;
  const displayed = await ui.displayedEmplId(page).innerText({ timeout: 5_000 });
  assertCurrent();
  if (displayed.trim() !== target.emplId) return;
  return latestHire(FrozenGridSchema.parse(grid), detail.jobInformation, target.emplRecord);
}
