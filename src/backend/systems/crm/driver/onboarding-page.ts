import type { Locator, Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { z } from "zod";
import { DateOnlySchema, EidSchema } from "../../../../rules/identity/ids.js";
import { CRM_UI_REGISTRY } from "./ui-registry.js";
import { countCrmSearchRowsWhenReady } from "./hire-operation.js";

const CRM_HOST = "act-crm.my.site.com";
const CRM_SEARCH_PATH = "/hr/ONB_SearchOnboardings";
const CRM_RECORD_PATH = "/hr/ONB_ViewOnboarding";
const NAVIGATION_TIMEOUT_MS = 30_000;
const STATE_TIMEOUT_MS = 30_000;
const EXPECTED_SEARCH_DATA_CELLS = 5;

const SearchRowSchema = z.strictObject({
  fullName: z.string().min(1),
  rawStage: z.string().min(1),
  recordId: z.string().min(1),
  recordUrl: z.url(),
});
export type CrmOnboardingSearchRow = z.infer<typeof SearchRowSchema>;

export const ExactRecordSchema = SearchRowSchema.extend({
  observedEid: EidSchema,
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  firstDayOfService: z.string(),
  department: z.string(), dateSigned: z.string(),
});
export type ExactCrmOnboardingRecord = z.infer<typeof ExactRecordSchema>;

function elementRecipe(id: string) {
  const element = CRM_UI_REGISTRY.elements.find((candidate) => candidate.id === id);
  if (element === undefined) throw new Error(`CRM UI registry has no element ${id}`);
  return element.locator;
}

function assertExactCrmLocation(
  rawUrl: string,
  expectedPath: string,
  expectedRecordId?: string,
): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.hostname !== CRM_HOST || url.pathname !== expectedPath) {
    throw new Error(
      `CRM navigation expected https://${CRM_HOST}${expectedPath} but landed on ${url.origin}${url.pathname}`,
    );
  }
  if (expectedRecordId !== undefined && url.searchParams.get("id") !== expectedRecordId) {
    throw new Error(`CRM navigation expected record ${expectedRecordId} but landed on a different record id`);
  }
  return url;
}

function searchUrl(query: string): string {
  const url = new URL(`https://${CRM_HOST}${CRM_SEARCH_PATH}`);
  url.searchParams.set("q", query);
  return url.href;
}

function recordUrlFromHref(href: string): Readonly<{ recordId: string; recordUrl: string }> {
  const url = new URL(href, `https://${CRM_HOST}`);
  assertExactCrmLocation(url.href, CRM_RECORD_PATH);
  const recordId = url.searchParams.get("id")?.trim();
  if (recordId === undefined || recordId.length === 0) {
    throw new Error(`CRM onboarding record link ${url.pathname} is missing its record id`);
  }
  return { recordId, recordUrl: url.href };
}

async function waitForExactHeading(assertCurrent: () => void, page: Page, name: string): Promise<Locator> {
  const heading = page.getByRole("heading", { name, exact: true });
  assertCurrent();
  await heading.first().waitFor({ state: "visible", timeout: STATE_TIMEOUT_MS });
  assertCurrent();
  const count = await heading.count();
  if (count !== 1) throw new Error(`CRM expected exactly one heading "${name}" but found ${String(count)}`);
  assertCurrent();
  return heading;
}

function assertSearchQuery(page: Page, query: string): void {
  const url = assertExactCrmLocation(page.url(), CRM_SEARCH_PATH);
  if (url.searchParams.get("q") !== query) {
    throw new Error(`CRM search expected query ${query} but the rendered page used a different query`);
  }
}

function searchRowsLocator(page: Page): Locator {
  const recipe = elementRecipe("crm.onboarding.search-result-rows");
  if (recipe.kind !== "css") throw new Error("CRM search-result row recipe changed kind unexpectedly");
  return page.locator(recipe.selector);
}

function searchRowCellsSelector(): string {
  const recipe = elementRecipe("crm.onboarding.search-result-row-cells");
  if (recipe.kind !== "row-cells") throw new Error("CRM search-result cells recipe changed kind unexpectedly");
  return recipe.selector;
}

function rowNameLink(row: Locator): Locator {
  const recipe = elementRecipe("crm.onboarding.search-result-name-link");
  if (recipe.kind !== "row-name-link") throw new Error("CRM search-result link recipe changed kind unexpectedly");
  return row.locator(recipe.selector);
}

async function readRequiredText(assertCurrent: () => void, locator: Locator, field: string): Promise<string> {
  assertCurrent();
  const text = await locator.textContent();
  if (text === null) throw new Error(`CRM ${field} rendered without text`);
  const value = text.trim();
  if (value.length === 0) throw new Error(`CRM ${field} was blank`);
  assertCurrent();
  return value;
}

async function readSearchRow(assertCurrent: () => void, row: Locator, cells: Locator, index: number) {
  const link = rowNameLink(row);
  assertCurrent();
  const linkCount = await link.count();
  if (linkCount !== 1) {
    throw new Error(`CRM search row ${String(index)} had ${String(linkCount)} record links; expected exactly one`);
  }
  assertCurrent();
  const href = await link.getAttribute("href");
  if (href === null || href.trim().length === 0) {
    throw new Error(`CRM search row ${String(index)} record link had no href`);
  }
  const { recordId, recordUrl } = recordUrlFromHref(href);
  assertCurrent();
  return SearchRowSchema.parse({
    fullName: await readRequiredText(assertCurrent, cells.nth(0), `search row ${String(index)} name`),
    rawStage: await readRequiredText(assertCurrent, cells.nth(4), `search row ${String(index)} process stage`),
    recordId,
    recordUrl,
  });
}

export async function searchCrmOnboardingRows(
  assertCurrent: () => void,
  page: Page,
  query: string,
): Promise<readonly CrmOnboardingSearchRow[]> {
  if (query.trim().length === 0) throw new Error("CRM onboarding search query cannot be blank");
  assertCurrent();
  await page.goto(searchUrl(query), {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  });
  assertCurrent();
  recordBrowserAction("opened", "crm.onboarding.search");
  assertCurrent();
  assertSearchQuery(page, query);
  await waitForExactHeading(assertCurrent, page, "Search Results");

  const rows = searchRowsLocator(page);
  const cellsSelector = searchRowCellsSelector();
  const emptyHeading = page.getByRole("heading", { name: "No search results were found.", exact: true });
  const rowCount = await countCrmSearchRowsWhenReady(assertCurrent, rows, cellsSelector, emptyHeading);
  assertCurrent();
  assertSearchQuery(page, query);
  const results: CrmOnboardingSearchRow[] = [];
  let auxiliaryRows = 0;
  for (let index = 0; index < rowCount; index += 1) {
    const row = rows.nth(index);
    const cells = row.locator(cellsSelector);
    assertCurrent();
    const cellCount = await cells.count();
    if (cellCount === 2) {
      auxiliaryRows += 1;
      if (auxiliaryRows > 1) throw new Error("CRM search rendered more than one auxiliary two-cell row");
      continue;
    }
    if (cellCount !== EXPECTED_SEARCH_DATA_CELLS) {
      throw new Error(
        `CRM search row ${String(index)} had ${String(cellCount)} direct cells; expected exactly ${String(EXPECTED_SEARCH_DATA_CELLS)}`,
      );
    }
    results.push(await readSearchRow(assertCurrent, row, cells, index));
  }

  await verifyEmptyState(assertCurrent, emptyHeading, results.length);
  assertCurrent();
  return Object.freeze(results);
}

async function verifyEmptyState(assertCurrent: () => void, emptyHeading: Locator, count: number) {
  if (count === 0) {
    assertCurrent();
    await emptyHeading.first().waitFor({ state: "visible", timeout: STATE_TIMEOUT_MS });
    assertCurrent();
    const emptyCount = await emptyHeading.count();
    if (emptyCount !== 1) {
      throw new Error(`CRM zero-result search expected one verified empty-state heading but found ${String(emptyCount)}`);
    }
  } else {
    assertCurrent();
    if (await emptyHeading.count() !== 0) {
      throw new Error("CRM search rendered data rows and the no-results state simultaneously");
    }
  }
}

type RecordFieldLabel =
  | "Employee First Name"
  | "Employee Last Name"
  | "UCPath Employee ID"
  | "First Day of Service (Effective Date)"
  | "Department"
  | "Date Signed";

function recordFieldLocator(page: Page, label: RecordFieldLabel): Locator {
  const recipe = elementRecipe("crm.onboarding.record-field-value");
  if (recipe.kind !== "label-following-cell") {
    throw new Error("CRM record-field recipe changed kind unexpectedly");
  }
  return page
    .locator(recipe.labelCell)
    .filter({ hasText: new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*$`, "u") })
    .locator(recipe.valueSelector);
}

async function readRecordField(
  assertCurrent: () => void,
  page: Page,
  label: RecordFieldLabel,
  blank: "allow" | "reject",
): Promise<string> {
  const locator = recordFieldLocator(page, label);
  assertCurrent();
  await locator.first().waitFor({ state: "visible", timeout: STATE_TIMEOUT_MS });
  assertCurrent();
  const count = await locator.count();
  if (count !== 1) throw new Error(`CRM record field "${label}" resolved ${String(count)} values; expected exactly one`);
  assertCurrent();
  const text = await locator.textContent();
  if (text === null) throw new Error(`CRM record field "${label}" rendered without text`);
  const value = text.trim();
  if (blank === "reject" && value.length === 0) throw new Error(`CRM record field "${label}" was blank`);
  assertCurrent();
  return value;
}

export async function openAndReadCrmRecord(
  assertCurrent: () => void,
  page: Page,
  row: CrmOnboardingSearchRow,
): Promise<ExactCrmOnboardingRecord> {
  assertCurrent();
  await page.goto(row.recordUrl, {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  });
  assertCurrent();
  recordBrowserAction("opened", "crm.onboarding.record");
  assertCurrent();
  assertExactCrmLocation(page.url(), CRM_RECORD_PATH, row.recordId);
  assertCurrent();
  const observedEid = EidSchema.parse(await readRecordField(assertCurrent, page, "UCPath Employee ID", "reject"));
  assertCurrent();
  const firstDayOfService = await readRecordField(assertCurrent, page, "First Day of Service (Effective Date)", "allow");
  assertCurrent();
  const dateSigned = await readRecordField(assertCurrent, page, "Date Signed", "allow");
  if (firstDayOfService !== "") parseCrmDateOnly(firstDayOfService, "First Day of Service");
  if (dateSigned !== "") parseCrmDateOnly(dateSigned, "Date Signed");
  assertCurrent();
  const result = ExactRecordSchema.parse({
    ...row,
    observedEid,
    firstName: await readRecordField(assertCurrent, page, "Employee First Name", "reject"),
    lastName: await readRecordField(assertCurrent, page, "Employee Last Name", "reject"),
    firstDayOfService,
    department: await readRecordField(assertCurrent, page, "Department", "allow"),
    dateSigned,
  });
  assertCurrent();
  return result;
}

export function parseCrmDateOnly(raw: string, field: string): z.infer<typeof DateOnlySchema> {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+\d{1,2}:\d{2}\s+(?:AM|PM))?$/u.exec(raw.trim());
  if (match === null) throw new Error(`CRM ${field} date "${raw}" is not M/D/YYYY with an optional time`);
  const month = Number(match[1]);
  const day = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`CRM ${field} date "${raw}" is not a real calendar date`);
  }
  return DateOnlySchema.parse(
    `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  );
}
