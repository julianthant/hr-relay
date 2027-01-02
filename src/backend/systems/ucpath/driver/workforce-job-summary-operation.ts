import type { Locator, Page } from "playwright";
import { z } from "zod";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { Eid, LocalDate } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { UCPATH_JOB_SUMMARY_PAGE_STATE, UcpathJobSummaryReadSchema } from "../../../../models/ui/ucpath-job-summary.js";
import type { UcpathJobSummaryRead } from "../../../../models/ui/ucpath-job-summary.js";
import { UCPATH_WORKFORCE_JOB_SUMMARY_UI as ui } from "./workforce-job-summary-ui-registry.js";
import {
  BUSINESS_UNIT, DIGITS, JOB_CODE, POSITION_NUMBER, STATUS_NOT_SHOWN, WORK_LOCATION,
  deriveWorkforceJobRow, pairJobSummaryGrid, pickRowInEffect, sameRows,
} from "./workforce-job-grid.js";
export { deriveWorkforceJobRow, pairJobSummaryGrid, pickRowInEffect } from "./workforce-job-grid.js";

export interface JobSummaryGridRow {
  readonly frozen: readonly string[];
  readonly emplRecord: string;
  readonly effectiveDate: string;
  readonly seq: number;
  readonly workLocation: readonly string[];
  readonly jobInformation: readonly string[];
}

const BOUND_MS = 30_000;
const GRID_RENDER_MS = 15_000;

export const WorkforceJobSummaryResultRowSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  emplRecord: z.string().regex(DIGITS),
  jobCode: z.string(),
  payrollStatus: z.string().min(1),
});
export type WorkforceJobSummaryResultRow = z.infer<typeof WorkforceJobSummaryResultRowSchema>;

export const FrozenGridSchema = z.strictObject({
  left: z.array(z.array(z.string())),
  right: z.array(z.array(z.string())),
});
export type FrozenGrid = z.infer<typeof FrozenGridSchema>;

export const WorkforceJobSummaryDetailSchema = z.strictObject({
  displayedEid: z.string().min(1),
  displayedName: z.string().min(1),
  workLocation: FrozenGridSchema,
  jobInformation: FrozenGridSchema,
});
export type WorkforceJobSummaryDetail = z.infer<typeof WorkforceJobSummaryDetailSchema>;

export type WorkforceJobSummarySearchOutcome =
  | Readonly<{ kind: "not-found"; marker: string }>
  | Readonly<{ kind: "detail" }>
  | Readonly<{ kind: "grid"; rows: readonly WorkforceJobSummaryResultRow[] }>;

export interface WorkforceJobSummaryPagePort {
  readonly search: (eid: Eid) => Promise<WorkforceJobSummarySearchOutcome>;
  readonly drill: (rowIndex: number) => Promise<void>;

  readonly readDetail: () => Promise<WorkforceJobSummaryDetail>;
}

function uniqueRecords(rows: readonly WorkforceJobSummaryResultRow[], emplId: Eid): Map<string, WorkforceJobSummaryResultRow> {
  const byRecord = new Map<string, WorkforceJobSummaryResultRow>();
  for (const row of rows) {
    if (byRecord.has(row.emplRecord)) {
      throw new Error(
        `Workforce Job Summary EID ${directIdentifierDisplay(emplId)} lists empl record ${row.emplRecord} on more than one result row`,
      );
    }
    byRecord.set(row.emplRecord, row);
  }
  return byRecord;
}

type JobDetails = { gridRows: JobSummaryGridRow[]; names: Set<string>; emplId: Eid };

function addDetail({ gridRows, names, emplId }: JobDetails, detail: WorkforceJobSummaryDetail) {
  const observed = EidSchema.safeParse(detail.displayedEid.trim());
  if (!observed.success) {
    throw new Error("Workforce Job Summary detail header shows an Empl ID that is not an EID");
  }
  if (observed.data !== emplId) {
    return UcpathJobSummaryReadSchema.parse({ state: "subject-mismatch", expectedEid: emplId, observedEid: observed.data });
  }
  names.add(detail.displayedName);
  for (const row of pairJobSummaryGrid(detail.workLocation, detail.jobInformation)) {
    gridRows.push(row);
  }
  return undefined;
}

async function confirmResults(pagePort: WorkforceJobSummaryPagePort, emplId: Eid, rows: readonly WorkforceJobSummaryResultRow[]) {
  const again = await pagePort.search(emplId);
  if (again.kind !== "grid" || !sameRows(
    again.rows.map((row) => [row.emplRecord, row.jobCode, row.payrollStatus]),
    rows.map((row) => [row.emplRecord, row.jobCode, row.payrollStatus]),
  )) {
    throw new Error(`Workforce Job Summary EID ${directIdentifierDisplay(emplId)} returned different results on a repeated search`);
  }
}

async function collectRecords(
  pagePort: WorkforceJobSummaryPagePort,
  outcome: Extract<WorkforceJobSummarySearchOutcome, { kind: "grid" }>,
  details: JobDetails,
) {
  const { gridRows, emplId } = details;
  const results = uniqueRecords(outcome.rows, emplId);
  if (results.size === 0) throw new Error(`Workforce Job Summary EID ${directIdentifierDisplay(emplId)} rendered an empty results grid`);
  let first = true;
  for (const [record, result] of results) {
    if (gridRows.some(({ emplRecord }) => emplRecord === record)) continue;
    if (!first) await confirmResults(pagePort, emplId, outcome.rows);
    first = false;
    await pagePort.drill(result.rowIndex);
    const refused = addDetail(details, await pagePort.readDetail());
    if (refused !== undefined) return refused;
  }
  const missing = [...results.keys()].filter((record) => !gridRows.some(({ emplRecord }) => emplRecord === record));
  if (missing.length > 0) {
    throw new Error(`Workforce Job Summary detail pages showed no rows for empl record(s) ${missing.join(", ")}`);
  }
  const extra = gridRows.filter(({ emplRecord }) => !results.has(emplRecord));
  if (extra.length > 0) {
    throw new Error(`Workforce Job Summary detail pages showed empl record(s) ${[...new Set(extra.map(({ emplRecord }) => emplRecord))].join(", ")} the results grid did not list`);
  }
  return { results };
}

function effectiveJobRows(
  gridRows: readonly JobSummaryGridRow[],
  statusByRecord: ReadonlyMap<string, string>,
  asOf: LocalDate | undefined,
) {
  const records = [...new Set(gridRows.map(({ emplRecord }) => emplRecord))];
  return records.map((record, rowIndex) => {
    const status = statusByRecord.get(record);
    const picked = pickRowInEffect(gridRows.filter(({ emplRecord }) => emplRecord === record), asOf);
    if (status === undefined) return deriveWorkforceJobRow(picked, STATUS_NOT_SHOWN, rowIndex);
    return deriveWorkforceJobRow(picked, asOf === undefined ? { state: "present", value: status }
      : { state: "absent", reason: "Search Payroll Status does not establish HR status on the requested date" }, rowIndex);
  });
}

export async function readWorkforceJobSummaryWithPagePort(
  pagePort: WorkforceJobSummaryPagePort,
  input: Readonly<{ emplId: Eid; asOf?: LocalDate }>,
  observedAt: string,
): Promise<UcpathJobSummaryRead> {
  const emplId = EidSchema.parse(input.emplId);
  const outcome = await pagePort.search(emplId);
  if (outcome.kind === "not-found") {
    return UcpathJobSummaryReadSchema.parse({ state: "employee-not-found", emplId, observedMarker: outcome.marker });
  }

  const gridRows: JobSummaryGridRow[] = [];
  const names = new Set<string>();
  const details = { gridRows, names, emplId };
  let statusByRecord: ReadonlyMap<string, string>;
  let searchResultRows: number;
  if (outcome.kind === "detail") {
    const refused = addDetail(details, await pagePort.readDetail());
    if (refused !== undefined) return refused;
    searchResultRows = 0;
    statusByRecord = new Map();
  } else {
    const collected = await collectRecords(pagePort, outcome, details);
    if (!("results" in collected)) return collected;
    const { results } = collected;
    searchResultRows = results.size;
    statusByRecord = new Map([...results].map(([record, row]) => [record, row.payrollStatus]));
  }

  if (names.size !== 1) throw new Error("Workforce Job Summary detail pages for one EID displayed different names");
  const jobRows = effectiveJobRows(gridRows, statusByRecord, input.asOf);
  return UcpathJobSummaryReadSchema.parse({
    state: "read",
    summary: {
      pageStateId: UCPATH_JOB_SUMMARY_PAGE_STATE,
      emplId,
      displayedName: [...names][0],
      jobRows,
      rowCount: jobRows.length,
      renderContext: {
        entry: outcome.kind === "detail" ? "auto-detail" : "drilled-from-grid",
        searchResultRows,
        employmentInstances: "already-complete",
      },
      observedAt,
    },
  });
}

async function readText(assertCurrent: () => void, locator: Locator, label: string): Promise<string> {
  assertCurrent();
  if (await locator.count() !== 1) throw new Error(`Workforce Job Summary ${label} did not render exactly once`);
  const text = (await locator.innerText({ timeout: BOUND_MS })).trim();
  assertCurrent();
  return text;
}

async function readFrozenGrid(
  assertCurrent: () => void,
  page: Page,
  tab: "work-location" | "job-information",
  minBlankCells: number,
): Promise<FrozenGrid> {
  const ids = { left: ui.frozenLeftTableId, right: ui.frozenRightTableId };
  const workLocation = tab === "work-location";
  assertCurrent();
  await page.waitForFunction(({ left, right, anchor, workLocation, minBlankCells, businessUnit, businessUnitColumn }) => {
    const leftTable = document.getElementById(left) as HTMLTableElement | null;
    const rightTable = document.getElementById(right) as HTMLTableElement | null;
    if (leftTable === null || rightTable === null || rightTable.rows.length === 0) return false;
    const pattern = new RegExp(anchor, "u");
    const unitPattern = new RegExp(businessUnit, "u");
    return leftTable.rows.length === rightTable.rows.length
      && Array.from(rightTable.rows).every((row) => {
        const firstCell = row.cells.item(0);
        if (firstCell === null) return false;
        const leading = (firstCell.textContent ?? "").trim();
        if (leading.length > 0) return pattern.test(leading);
        if (row.cells.length < minBlankCells) return false;
        const hasBusinessUnit = unitPattern.test((row.cells.item(businessUnitColumn)?.textContent ?? "").trim());
        if (workLocation) return hasBusinessUnit;
        const rowText = row.textContent;
        return !hasBusinessUnit && rowText !== null && rowText.trim().length > 0;
      });
  }, {
    ...ids,
    anchor: (workLocation ? POSITION_NUMBER : JOB_CODE).source,
    workLocation,
    minBlankCells,
    businessUnit: BUSINESS_UNIT.source,
    businessUnitColumn: WORK_LOCATION.businessUnit,
  }, { timeout: GRID_RENDER_MS });
  assertCurrent();
  const grid = await page.evaluate(({ left, right }) => {
    const tables: string[][][] = [];
    for (const id of [left, right]) {
      const rows = (document.getElementById(id) as HTMLTableElement | null)?.rows ?? [];
      tables.push(Array.from(rows).map(row => Array.from(row.cells).map(cell =>
        (cell.textContent ?? "").replace(/\s+/gu, " ").trim())));
    }
    const [leftRows, rightRows] = tables;
    return { left: leftRows, right: rightRows };
  }, ids);
  assertCurrent();
  return FrozenGridSchema.parse(grid);
}

async function openSearch(assertCurrent: () => void, page: Page) {
  const goto = async () => {
    assertCurrent();
    await page.goto(ui.url, { waitUntil: "domcontentloaded", timeout: BOUND_MS });
    assertCurrent();
    recordBrowserAction("opened", "ucpath.workforce-job-summary.search");
  };
  await goto();
  if (page.url().includes(ui.campusDiscoveryUrlMarker)) {
    await ui.campusDiscoveryUcsdLink(page).click({ timeout: BOUND_MS });
    assertCurrent();
    recordBrowserAction("clicked", "ucpath.workforce-job-summary.campus-discovery-ucsd");
    await page.waitForURL((url) => !url.href.includes(ui.campusDiscoveryUrlMarker), { timeout: BOUND_MS });
    assertCurrent();
    if (!page.url().includes(ui.componentUrlMarker)) await goto();
  }
  await ui.emplIdInput(page).waitFor({ state: "visible", timeout: BOUND_MS });
  assertCurrent();
}

async function searchJobs(assertCurrent: () => void, page: Page, eid: Eid): Promise<WorkforceJobSummarySearchOutcome> {
  await openSearch(assertCurrent, page);
  await ui.emplIdInput(page).fill(eid, { timeout: BOUND_MS });
  assertCurrent();
  recordBrowserAction("typed", "ucpath.workforce-job-summary.empl-id-input", eid);
  await ui.searchButton(page).click({ timeout: BOUND_MS });
  assertCurrent();
  recordBrowserAction("clicked", "ucpath.workforce-job-summary.search-button");

  const noResults = ui.noResults(page);
  const detail = ui.personName(page);
  const rows = ui.resultRows(page);
  await noResults.or(detail).or(rows.first()).first().waitFor({ state: "visible", timeout: BOUND_MS });
  assertCurrent();
  const [noResultsShown, detailShown, rowCount] = await Promise.all([noResults.isVisible(), detail.isVisible(), rows.count()]);
  assertCurrent();
  if ([noResultsShown, detailShown, rowCount > 0].filter(Boolean).length !== 1) {
    throw new Error("Workforce Job Summary search settled on more than one of: no results, a detail page, a results grid");
  }
  if (noResultsShown) return { kind: "not-found", marker: await readText(assertCurrent, noResults, "no-results message") };
  if (detailShown) return { kind: "detail" };
  const parsed: WorkforceJobSummaryResultRow[] = [];
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const row = rows.nth(rowIndex);
    parsed.push(WorkforceJobSummaryResultRowSchema.parse({
      rowIndex,
      emplRecord: await readText(assertCurrent, ui.resultEmplRecord(row), "result Empl Record"),
      jobCode: await readText(assertCurrent, ui.resultJobCode(row), "result Job Code"),
      payrollStatus: await readText(assertCurrent, ui.resultPayrollStatus(row), "result Payroll Status"),
    }));
  }
  return { kind: "grid", rows: parsed };
}

function createPlaywrightWorkforceJobSummaryPage(assertCurrent: () => void, page: Page): WorkforceJobSummaryPagePort {
  const waitForDetail = async () => {
    assertCurrent();
    await ui.personName(page).waitFor({ state: "visible", timeout: BOUND_MS });
    assertCurrent();
  };
  const openTab = async (tab: Locator, id: string) => {
    assertCurrent();
    await tab.click({ timeout: BOUND_MS });
    assertCurrent();
    recordBrowserAction("clicked", id);
  };

  return {
    search: (eid) => searchJobs(assertCurrent, page, eid),
    async drill(rowIndex) {
      assertCurrent();
      await ui.resultDrillIn(ui.resultRows(page).nth(rowIndex)).click({ timeout: BOUND_MS });
      assertCurrent();
      recordBrowserAction("clicked", "ucpath.workforce-job-summary.result-drill-in");
      await waitForDetail();
    },
    async readDetail() {
      await waitForDetail();
      const displayedEid = await readText(assertCurrent, ui.displayedEmplId(page), "displayed Empl ID");
      const displayedName = await readText(assertCurrent, ui.personName(page), "displayed name");
      await openTab(ui.workLocationTab(page), "ucpath.workforce-job-summary.work-location-tab");
      const workLocation = await readFrozenGrid(assertCurrent, page, "work-location", WORK_LOCATION.minCells);
      await openTab(ui.jobInformationTab(page), "ucpath.workforce-job-summary.job-information-tab");
      const minJobCells = Math.max(...workLocation.right.map((row) => row.length)) + 1;
      const jobInformation = await readFrozenGrid(assertCurrent, page, "job-information", minJobCells);
      recordBrowserAction("read", "ucpath.workforce-job-summary.job-grid");
      return WorkforceJobSummaryDetailSchema.parse({ displayedEid, displayedName, workLocation, jobInformation });
    },
  };
}

export async function readWorkforceJobSummaryOnPage(
  assertCurrent: () => void,
  page: Page,
  input: Readonly<{ emplId: Eid; asOf?: LocalDate }>,
  observedAt: string,
): Promise<UcpathJobSummaryRead> {
  const result = await readWorkforceJobSummaryWithPagePort(createPlaywrightWorkforceJobSummaryPage(assertCurrent, page), input, observedAt);
  assertCurrent();
  return result;
}
