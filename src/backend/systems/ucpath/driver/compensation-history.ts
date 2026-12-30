import { z } from "zod";
import type { Locator, Page } from "playwright";
import { CompensationHistoryRowSchema, type CompensationHistoryRow, type CompensationJob } from "../../../../models/ui/ucpath-compensation.js";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";
import { UCPATH_WORKFORCE_JOB_SUMMARY_UI as ui } from "./workforce-job-summary-ui-registry.js";
import { createPlaywrightWorkforceJobSummaryPage, FrozenGridSchema } from "./workforce-job-summary-operation.js";

const rowIds = z.array(z.string().regex(/^\d+$/u));
const HistoryGrid = FrozenGridSchema.extend({ leftIds: rowIds, rightIds: rowIds });
type Grid = Readonly<{ grid: z.output<typeof HistoryGrid>; rateColumn: number }>;
const key = (row: readonly string[]) => JSON.stringify(row.slice(1, 4));

function pairedRows(grid: Grid["grid"]) {
  const { left, right, leftIds, rightIds } = grid;
  if (!left.length || left.length !== right.length || leftIds.length !== left.length || rightIds.length !== right.length)
    throw new Error("Compensation history frozen columns disagree");
  const byId = new Map(right.map((cells, index) => [rightIds[index], cells]));
  if (byId.size !== right.length || new Set(leftIds).size !== left.length) throw new Error("Compensation history has duplicate row identity");
  return left.map((cells, index) => {
    const id = leftIds[index];
    const matched = byId.get(id);
    if (!/^\d+$/u.test(id) || matched === undefined) throw new Error("Compensation history row identity is missing");
    if (cells.length < 4 || !/^\d+$/u.test(cells[1]) || !/^\d+$/u.test(cells[3])) throw new Error("Compensation history frozen identity is unreadable");
    return { left: cells, right: matched };
  });
}

export function joinCompensationHistory(grids: readonly Grid[], record: string): CompensationHistoryRow[] {
  if (grids.length !== 4) throw new Error("Compensation history requires all four tabs");
  const rates = grids[3];
  const maps = grids.map(({ grid }) => {
    const selected = pairedRows(grid).filter(({ left }) => left[1] === record);
    const map = new Map(selected.map(row => [key(row.left), row]));
    if (selected.length === 0 || map.size !== selected.length) throw new Error("Compensation history has missing or duplicate rows");
    return map;
  });
  const identities = [...maps[0].keys()];
  if (maps.some(map => map.size !== identities.length || identities.some(id => !map.has(id)))) throw new Error("Compensation history tabs list different effective rows");
  return identities.map(id => {
    const action = maps[0].get(id), job = maps[1].get(id), position = maps[2].get(id), rate = maps[3].get(id);
    if (action === undefined || job === undefined || position === undefined || rate === undefined) throw new Error("Compensation history join is incomplete");
    const width = action.right.length;
    if ((width !== 4 && !(width === 5 && action.right[4] === "")) || position.right.length < 7 || job.right.length < 2) throw new Error("Compensation history column layout changed");
    const raw = rate.right[rates.rateColumn];
    if (raw === undefined) throw new Error("Compensation history hourly rate column is missing");
    const value = Number(raw.replaceAll(",", ""));
    const hourlyRate = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(raw) && Number.isFinite(value) && value > 0 ? value : null;
    return CompensationHistoryRowSchema.parse({ effectiveDate: action.left[2], sequence: Number(action.left[3]), jobCode: job.right[0],
      positionNumber: position.right[0], hourlyRate, action: action.right[0], actionReason: action.right[1] });
  });
}

async function readTab(assertCurrent: () => void, page: Page, tab: Locator, column: string): Promise<Grid> {
  assertCurrent();
  await tab.click({ timeout: 30_000 });
  assertCurrent();
  const header = page.getByRole("columnheader").filter({ hasText: new RegExp(`^\\s*${column}\\s*$`, "u") });
  await header.waitFor({ state: "visible", timeout: 30_000 });
  if (await header.count() !== 1) throw new Error("Compensation history column is ambiguous");
  const rateColumn = await header.evaluate(node => node instanceof HTMLTableCellElement ? node.cellIndex : -1);
  assertCurrent();
  const grid = HistoryGrid.parse(await page.evaluate(({ left, right }) => {
    const history = {
      read(id: string) {
        const table = document.getElementById(id);
        if (!(table instanceof HTMLTableElement)) throw new Error("Compensation history grid is absent");
        const rows = Array.from(table.rows);
        const ids = rows.map(row => /_row(\d+)$/u.exec(row.id)?.[1]);
        const cells = rows.map(row => Array.from(row.cells, cell => (cell.textContent ?? "").replace(/\s+/gu, " ").trim()));
        return { ids, cells };
      },
    };
    const frozen = history.read(left);
    const values = history.read(right);
    return { left: frozen.cells, leftIds: frozen.ids, right: values.cells, rightIds: values.ids };
  }, { left: ui.frozenLeftTableId, right: ui.frozenRightTableId }));
  assertCurrent();
  const range = page.getByText(/^\d+(?:-\d+)? of \d+$/u, { exact: true });
  if (await range.count() !== 1) throw new Error("Compensation history row coverage is unreadable");
  const match = /^(\d+)(?:-(\d+))? of (\d+)$/u.exec((await range.innerText()).trim());
  if (match === null || match[1] !== "1" || Number(match[2] ?? match[1]) !== Number(match[3]) || grid.left.length !== Number(match[3])) throw new Error("Compensation history grid is incomplete");
  return { grid, rateColumn };
}

export async function readCompensationHistory(assertCurrent: () => void, page: Page, job: CompensationJob, capture: () => Promise<void>) {
  const port = createPlaywrightWorkforceJobSummaryPage(assertCurrent, page), found = await port.search(job.emplId);
  if (found.kind === "not-found") throw new Error("Compensation job history was not found");
  if (found.kind === "grid") {
    const matching = found.rows.filter(row => row.emplRecord === job.emplRecord);
    if (matching.length !== 1) throw new Error("Compensation job history record is ambiguous");
    await port.drill(matching[0].rowIndex);
  }
  const eid = (await ui.displayedEmplId(page).innerText()).trim(), name = (await ui.personName(page).innerText()).trim();
  if (eid !== job.emplId || !matchesExactPersonName(name, job.expectedName)) throw new Error("Compensation job history subject differs");
  const tabs = [[page.getByRole("tab", { name: "General", exact: true }), "Action"], [ui.jobInformationTab(page), "Job Code"],
    [ui.workLocationTab(page), "Position Number"], [page.getByRole("tab", { name: "Compensation", exact: true }), "Hourly Rate"]] as const;
  const grids: Grid[] = [];
  for (const [tab, column] of tabs) {
    grids.push(await readTab(assertCurrent, page, tab, column));
    await capture();
  }
  assertCurrent();
  return joinCompensationHistory(grids, job.emplRecord);
}
