import type { Locator, Page } from "playwright";
import { TransactionEmployeeInput, TransactionEmployeeResult } from "../../../../models/systems/ucpath/read-transaction-employee.js";
import type { z } from "zod";
import { UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID } from "../../../../models/ui/ucpath-transaction-findings.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";
import { resolveUcpathFindingIndexedElement } from "./registry-locators.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { ensureCompleteFindingList, SEARCH_CAP_REASON } from "./transaction-findings-operation.js";
import { NO_RESULTS_MARKER } from "./transaction-search.js";
import { TRANSACTION_EMPLOYEE_RECIPES as recipes } from "./transaction-employee-recipes.js";

const URL = "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/UC_EXTENSIONS.UC_SS_TBH.GBL";
const BOUND = 45_000;

async function oneVisible(locator: Locator, assertCurrent: () => void): Promise<string> {
  assertCurrent();
  if (await locator.count() !== 1 || !await locator.isVisible()) throw new Error("Process EID requires exactly one visible source value");
  const value = (await locator.innerText()).replace(/\s+/gu, " ").trim();
  assertCurrent();
  if (!value) throw new Error("Process EID source value is blank");
  return value;
}

export function parseTransactionEmployeeRouting(text: string, transactionNumber: string) {
  const match = /Transaction:\s*(T\d{4,})\s*,\s*ID:\s*([^,]*)\s*,\s*Effdt:\s*(\d{4}-\d{1,2}-\d{1,2})\s*,/iu.exec(text);
  if (!match || match[1].toUpperCase() !== transactionNumber) throw new Error("Process EID routing strip does not match the transaction");
  const id = match[2].trim();
  if (!id || /^(?:NEW|PENDING)$/iu.test(id)) return { emplId: null, effectiveDate: match[3] };
  const parsed = EidSchema.safeParse(id);
  if (!parsed.success) throw new Error("Process EID routing strip has an unrecognized employee ID");
  return { emplId: parsed.data, effectiveDate: match[3] };
}

async function readEmployeeDetail(page: Page, transactionNumber: string, assertCurrent: () => void) {
  const receipt = await oneVisible(page.locator(recipes.receipt), assertCurrent);
  if (receipt.toUpperCase() !== transactionNumber) throw new Error("Process EID opened a different transaction");
  const ucpathName = await oneVisible(page.locator(recipes.hireNames), assertCurrent);
  const approvalStatus = await oneVisible(page.locator(recipes.approval), assertCurrent);
  const routing = await oneVisible(page.getByText(new RegExp(`^Transaction:\\s*${transactionNumber}\\s*,\\s*ID:`, "i")), assertCurrent);
  return TransactionEmployeeResult.parse({ state: "found", transactionNumber, ucpathName, approvalStatus,
    ...parseTransactionEmployeeRouting(routing, transactionNumber) });
}

function searchSignal({ selectors, noResultsPattern, sawProcessing }: {
  selectors: typeof recipes;
  noResultsPattern: string;
  sawProcessing: boolean;
}) {
  const visible = (selector: string) => [...document.querySelectorAll(selector)].some(node =>
    node.getBoundingClientRect().height > 0 && getComputedStyle(node).visibility === "visible");
  const noResults = new RegExp(noResultsPattern, "iu").test(document.body.innerText);
  if (visible(selectors.processing)) return !sawProcessing && !noResults && "processing";
  if (visible(selectors.receipt) || visible(selectors.resultRows)) return "result";
  return sawProcessing && noResults && "empty";
}

async function waitForSearchSignal(page: Page, sawProcessing: boolean, timeout: number) {
  try {
    const signal = await page.waitForFunction(searchSignal, {
      selectors: recipes, noResultsPattern: NO_RESULTS_MARKER.source, sawProcessing,
    }, { timeout, polling: 50 });
    try {
      return await signal.jsonValue();
    } finally {
      await signal.dispose();
    }
  } catch (error) {
    if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
  }
}

async function waitForSearch(assertCurrent: () => void, page: Page, clock: Pick<Clock, "monotonicMs">) {
  const deadline = clock.monotonicMs() + BOUND;
  let sawProcessing = false;
  let remaining = deadline - clock.monotonicMs();
  while (remaining > 0) {
    assertCurrent();
    const signal = await waitForSearchSignal(page, sawProcessing, Math.min(250, remaining));
    assertCurrent();
    remaining = deadline - clock.monotonicMs();
    if (signal === "processing") sawProcessing = true;
    if (remaining > 0 && (signal === "result" || signal === "empty")) return signal;
  }
  assertCurrent();
  throw new Error("Process EID search did not settle within its response budget");
}

async function openExactRow(page: Page, transactionNumber: string, assertCurrent: () => void) {
  const reported = await ensureCompleteFindingList(assertCurrent, page);
  if (reported === 300) throw new Error(SEARCH_CAP_REASON);
  const rows = page.locator(recipes.resultRows);
  let match: Locator | undefined;
  for (let index = 0; index < reported; index++) {
    const cell = resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, index);
    const row = rows.nth(index);
    if (await row.filter({ has: cell }).count() !== 1) throw new Error("Process EID transaction cell is missing from its row");
    const value = (await oneVisible(cell, assertCurrent)).toUpperCase();
    if (!/^T\d{4,}$/u.test(value)) throw new Error("Process EID transaction cell is invalid");
    if (value !== transactionNumber) continue;
    if (match) throw new Error("Process EID search has duplicate exact transaction rows");
    match = cell;
  }
  if (!match) throw new Error("Process EID search has no exact transaction row");
  if (await rows.count() !== reported || await page.locator(recipes.processing).filter({ visible: true }).count()
    || await page.getByText(NO_RESULTS_MARKER).count() || await page.locator(recipes.receipt).count()
    || (await oneVisible(match, assertCurrent)).toUpperCase() !== transactionNumber) {
    throw new Error("Process EID search changed before opening the transaction");
  }
  assertCurrent();
  await rows.filter({ has: match.filter({ hasText: new RegExp(`^\\s*${transactionNumber}\\s*$`, "iu") }) }).click({ timeout: BOUND });
}

export async function readTransactionEmployeeOnPage(
  assertCurrent: () => void,
  page: Page,
  input: z.input<typeof TransactionEmployeeInput>,
  clock: Pick<Clock, "monotonicMs"> = systemClock,
): Promise<z.output<typeof TransactionEmployeeResult>> {
  const { transactionNumber } = TransactionEmployeeInput.parse(input);
  assertCurrent();
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: BOUND });
  assertCurrent();
  const search = page.locator(recipes.search);
  await search.waitFor({ state: "visible", timeout: BOUND });
  if (await search.count() !== 1) throw new Error("Process EID transaction search is ambiguous");
  await search.fill(transactionNumber);
  const noResults = page.getByText(NO_RESULTS_MARKER);
  if (await noResults.count() || await page.locator(`${recipes.receipt}, ${recipes.resultRows}`).count()
    || await page.locator(recipes.processing).filter({ visible: true }).count()) {
    throw new Error("Process EID search contains stale transaction evidence");
  }
  assertCurrent();
  await page.locator(recipes.searchButton).click();
  const settlement = await waitForSearch(assertCurrent, page, clock);
  assertCurrent();
  if (settlement === "empty") {
    await oneVisible(noResults, assertCurrent);
    if (await page.locator(recipes.processing).filter({ visible: true }).count()
      || await page.locator(`${recipes.receipt}, ${recipes.resultRows}`).count()) {
      throw new Error("Process EID search has conflicting result states");
    }
    assertCurrent();
    return { state: "not-found", transactionNumber };
  }
  if (await noResults.count()) throw new Error("Process EID search has conflicting result states");
  if (await page.locator(recipes.receipt).count() && await page.locator(recipes.resultRows).count()) throw new Error("Process EID search has conflicting detail and list states");
  if (!await page.locator(recipes.receipt).count()) {
    await openExactRow(page, transactionNumber, assertCurrent);
    await page.locator(recipes.receipt).waitFor({ state: "visible", timeout: BOUND });
  }
  return readEmployeeDetail(page, transactionNumber, assertCurrent);
}
