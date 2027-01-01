import type { Locator, Page } from "playwright";
import { TransactionEmployeeInput, TransactionEmployeeResult } from "../../../../models/systems/ucpath/read-transaction-employee.js";
import type { z } from "zod";
import { UCPATH_SS_SMART_HR_RESULT_COUNTER, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID } from "../../../../models/ui/ucpath-transaction-findings.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";
import { resolveUcpathFindingElement, resolveUcpathFindingIndexedElement, ucpathFindingElementById } from "./registry-locators.js";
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

async function detailBinding(page: Page, transactionNumber: string, assertCurrent: () => void) {
  assertCurrent();
  const routing = page.getByText(new RegExp(`^Transaction:\\s*${transactionNumber}\\s*,\\s*ID:`, "i"));
  const result = await routing.evaluateAll((strips, { selectors, noResultsPattern }) => {
    const detail = { read(nodes: readonly Element[], whitespace: "collapse" | "preserve" = "collapse") {
      const node = nodes[0];
      if (nodes.length !== 1 || !(node instanceof HTMLElement) || !node.getBoundingClientRect().height
        || !node.getBoundingClientRect().width || getComputedStyle(node).visibility !== "visible") {
        throw new Error("Process EID requires exactly one visible source value");
      }
      const text = node.innerText;
      if (!text.trim()) return "";
      return whitespace === "preserve" ? text : text.replace(/\s+/gu, " ").trim();
    } };
    if (document.querySelector(selectors.resultRows) || new RegExp(noResultsPattern, "iu").test(document.body.textContent ?? "")
      || [...document.querySelectorAll(selectors.processing)].some(node =>
        node.getBoundingClientRect().height > 0 && getComputedStyle(node).visibility === "visible")) {
      throw new Error("Process EID has conflicting detail states");
    }
    return { receipt: detail.read([...document.querySelectorAll(selectors.receipt)]),
      ucpathName: detail.read([...document.querySelectorAll(selectors.hireNames)], "preserve"),
      approvalStatus: detail.read([...document.querySelectorAll(selectors.approval)]), routing: detail.read(strips) };
  }, { selectors: recipes, noResultsPattern: NO_RESULTS_MARKER.source });
  assertCurrent();
  return result;
}

async function readEmployeeDetail(page: Page, transactionNumber: string, assertCurrent: () => void) {
  const detail = await detailBinding(page, transactionNumber, assertCurrent);
  if (detail.receipt.toUpperCase() !== transactionNumber) throw new Error("Process EID opened a different transaction");
  if (JSON.stringify(detail) !== JSON.stringify(await detailBinding(page, transactionNumber, assertCurrent))) {
    throw new Error("Process EID detail changed while reading the transaction");
  }
  return TransactionEmployeeResult.parse({ state: "found", transactionNumber, ucpathName: detail.ucpathName,
    approvalStatus: detail.approvalStatus, ...parseTransactionEmployeeRouting(detail.routing, transactionNumber) });
}

function searchSignal({ selectors, noResultsPattern, sawProcessing, transactionNumber }: {
  selectors: typeof recipes;
  noResultsPattern: string;
  sawProcessing: boolean;
  transactionNumber: string;
}) {
  const dom = { visible(selector: string) {
    return [...document.querySelectorAll(selector)].filter(node =>
      node.getBoundingClientRect().height > 0 && getComputedStyle(node).visibility === "visible");
  } };
  const noResults = new RegExp(noResultsPattern, "iu").test(document.body.innerText);
  const form = dom.visible(selectors.search);
  if (dom.visible(selectors.processing).length) return !sawProcessing && !noResults && form.length === 0 && "processing";
  if (dom.visible(selectors.receipt).length || dom.visible(selectors.resultRows).length) return "result";
  return sawProcessing && noResults && form.length === 1 && form[0] instanceof HTMLInputElement
    && form[0].value === transactionNumber && dom.visible(selectors.searchButton).length === 1 && "empty";
}

async function waitForSearchSignal(page: Page, transactionNumber: string, sawProcessing: boolean, timeout: number) {
  try {
    const signal = await page.waitForFunction(searchSignal, {
      selectors: recipes, noResultsPattern: NO_RESULTS_MARKER.source, sawProcessing, transactionNumber,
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

async function waitForSearch(assertCurrent: () => void, page: Page, transactionNumber: string, clock: Pick<Clock, "monotonicMs">) {
  const deadline = clock.monotonicMs() + BOUND;
  let sawProcessing = false;
  let remaining = deadline - clock.monotonicMs();
  while (remaining > 0) {
    assertCurrent();
    const signal = await waitForSearchSignal(page, transactionNumber, sawProcessing, Math.min(250, remaining));
    assertCurrent();
    remaining = deadline - clock.monotonicMs();
    if (signal === "processing") sawProcessing = true;
    if (remaining > 0 && (signal === "result" || signal === "empty")) return signal;
  }
  assertCurrent();
  throw new Error("Process EID search did not settle within its response budget");
}

async function requireSettledEmpty(page: Page, transactionNumber: string, assertCurrent: () => void) {
  assertCurrent();
  const empty = await page.getByText(NO_RESULTS_MARKER).evaluateAll((banners, { selectors, transactionNumber }) => {
    const dom = { visible(node: Element) {
      return node.getBoundingClientRect().height > 0 && node.getBoundingClientRect().width > 0 && getComputedStyle(node).visibility === "visible";
    } };
    const form = document.querySelectorAll(selectors.search);
    const button = document.querySelectorAll(selectors.searchButton);
    return banners.length === 1 && dom.visible(banners[0]) && form.length === 1 && form[0] instanceof HTMLInputElement
      && dom.visible(form[0]) && form[0].value === transactionNumber && button.length === 1 && dom.visible(button[0])
      && !document.querySelector(`${selectors.receipt}, ${selectors.resultRows}`)
      && ![...document.querySelectorAll(selectors.processing)].some(node => dom.visible(node));
  }, { selectors: recipes, transactionNumber });
  assertCurrent();
  if (!empty) throw new Error("Process EID search has conflicting result states");
}

async function readGridBinding(page: Page, reported: number, assertCurrent: () => void) {
  const rows = page.locator(recipes.resultRows);
  const binding: string[] = [];
  for (let index = 0; index < reported; index++) {
    const cell = resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, index);
    if (await rows.nth(index).filter({ has: cell }).count() !== 1) throw new Error("Process EID transaction cell is missing from its row");
    const value = (await oneVisible(cell, assertCurrent)).toUpperCase();
    if (!/^T\d{4,}$/u.test(value)) throw new Error("Process EID transaction cell is invalid");
    binding.push(value);
  }
  return binding;
}

async function requireUnchangedGrid(page: Page, binding: string[], assertCurrent: () => void) {
  const cell = ucpathFindingElementById(UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID).locator;
  if (cell.kind !== "indexed-css") throw new Error("Process EID requires indexed transaction cells");
  assertCurrent();
  const unchanged = await resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_RESULT_COUNTER).evaluateAll((counters, args) => {
    const dom = { visible(node: Element) {
      return node.getBoundingClientRect().height > 0 && node.getBoundingClientRect().width > 0 && getComputedStyle(node).visibility === "visible";
    } };
    const rows = [...document.querySelectorAll(args.selectors.resultRows)];
    const expectedCounter = `1-${args.binding.length} of ${args.binding.length}`;
    if (counters.length !== 1 || !(counters[0] instanceof HTMLElement) || !dom.visible(counters[0])
      || counters[0].innerText.trim() !== expectedCounter || rows.length !== args.binding.length
      || document.querySelector(args.selectors.receipt) || new RegExp(args.noResultsPattern, "iu").test(document.body.textContent ?? "")
      || [...document.querySelectorAll(args.selectors.processing)].some(node => dom.visible(node))) return false;
    return rows.every((row, index) => {
      const cells = document.querySelectorAll(`${args.cell.selectorPrefix}${String(index)}${args.cell.selectorSuffix}`);
      const cell = cells[0];
      return cells.length === 1 && cell instanceof HTMLElement && row.contains(cell) && dom.visible(row) && dom.visible(cell)
        && cell.innerText.replace(/\s+/gu, " ").trim().toUpperCase() === args.binding[index];
    });
  }, { selectors: recipes, binding, cell, noResultsPattern: NO_RESULTS_MARKER.source });
  assertCurrent();
  if (!unchanged) throw new Error("Process EID search changed before opening the transaction");
}

async function openExactRow(page: Page, transactionNumber: string, assertCurrent: () => void) {
  const reported = await ensureCompleteFindingList(assertCurrent, page);
  if (reported === 300) throw new Error(SEARCH_CAP_REASON);
  const binding = await readGridBinding(page, reported, assertCurrent);
  const index = binding.indexOf(transactionNumber);
  if (index === -1) throw new Error("Process EID search has no exact transaction row");
  if (index !== binding.lastIndexOf(transactionNumber)) throw new Error("Process EID search has duplicate exact transaction rows");
  const match = resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, index);
  await requireUnchangedGrid(page, binding, assertCurrent);
  await page.locator(recipes.resultRows).filter({ has: match.filter({ hasText: new RegExp(`^\\s*${transactionNumber}\\s*$`, "iu") }) }).click({ timeout: BOUND });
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
  const settlement = await waitForSearch(assertCurrent, page, transactionNumber, clock);
  assertCurrent();
  if (settlement === "empty") {
    await requireSettledEmpty(page, transactionNumber, assertCurrent);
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
