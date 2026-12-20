import type { Locator, Page } from "playwright";
import { TransactionEmployeeInput, TransactionEmployeeResult } from "../../../../models/systems/ucpath/read-transaction-employee.js";
import type { z } from "zod";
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
  if (id && !/^(?:NEW|PENDING)$/iu.test(id) && !/^\d{5,}$/u.test(id)) throw new Error("Process EID routing strip has an unrecognized employee ID");
  return { emplId: !id || /^(?:NEW|PENDING)$/iu.test(id) ? null : EidSchema.parse(id), effectiveDate: match[3] };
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

export async function readTransactionEmployeeOnPage(assertCurrent: () => void, page: Page, input: z.input<typeof TransactionEmployeeInput>): Promise<z.output<typeof TransactionEmployeeResult>> {
  const { transactionNumber } = TransactionEmployeeInput.parse(input);
  assertCurrent();
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: BOUND });
  assertCurrent();
  const search = page.locator(recipes.search);
  await search.waitFor({ state: "visible", timeout: BOUND });
  if (await search.count() !== 1) throw new Error("Process EID transaction search is ambiguous");
  await search.fill(transactionNumber);
  const noResults = page.getByText(NO_RESULTS_MARKER);
  if (await noResults.count() || await page.locator(`${recipes.receipt}, ${recipes.resultRows}`).count()) throw new Error("Process EID search contains stale transaction evidence");
  assertCurrent();
  await page.locator(recipes.searchButton).click();
  await page.waitForFunction(selectors => {
    const visible = (selector: string) => [...document.querySelectorAll(selector)].some(node => node.getBoundingClientRect().height > 0);
    return visible(selectors.receipt) || visible(selectors.resultRows) || /No matching values were found/iu.test(document.body.innerText);
  }, recipes, { timeout: BOUND });
  assertCurrent();
  if (await noResults.count()) {
    await oneVisible(noResults, assertCurrent);
    if (await page.locator(recipes.receipt).count() || await page.locator(recipes.resultRows).count()) throw new Error("Process EID search has conflicting result states");
    return { state: "not-found", transactionNumber };
  }
  if (await page.locator(recipes.receipt).count() && await page.locator(recipes.resultRows).count()) throw new Error("Process EID search has conflicting detail and list states");
  if (!await page.locator(recipes.receipt).count()) {
    if (await ensureCompleteFindingList(assertCurrent, page) === 300) throw new Error(SEARCH_CAP_REASON);
    const rows = page.locator(recipes.resultRows).filter({ hasText: new RegExp(`\\b${transactionNumber}\\b`, "u") });
    if (await rows.count() !== 1) throw new Error("Process EID search has no unique exact transaction row");
    assertCurrent();
    await rows.click();
    await page.locator(recipes.receipt).waitFor({ state: "visible", timeout: BOUND });
  }
  return readEmployeeDetail(page, transactionNumber, assertCurrent);
}
