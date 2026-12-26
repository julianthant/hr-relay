import type { Locator, Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import type { Eid } from "../../../../rules/identity/ids.js";
import {
  UCPATH_SS_SMART_HR_SEARCH_READY,
  UCPATH_SS_SMART_HR_SEARCH_EID_INPUT,
  UCPATH_SS_SMART_HR_SEARCH_BUTTON,
  UcpathSsSmartHrSettlementDiagnosticSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathSsSmartHrSettlementDiagnostic } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { UCPATH_SS_SMART_HR_RECEIPT_DISPLAY } from "../../../../models/ui/ucpath-ss-smart-hr.js";
import { resolveUcpathElement, ucpathElementById, waitForUcpathState } from "./registry-locators.js";

import { requireSearchCriteria, UCPATH_HIRE_UI } from "./hire-ui-registry.js";
export const DRIVER_ANCHOR = Object.freeze({
  searchEmplIdOperator: '[id="UC_SS_TBH_DVW_EMPLID$op"]',
  searchCriteriaBanner: "#PTS_CRITTEXT_DISP",
  searchResultRow: 'tr[id^="trPTS_CFG_CL_STD_RSL"]',
  errorBanner: ".PSERROR, #ALERTMSG, .ps_alert-error",
});

const EQUALS_OPERATOR = "2";

const NO_RESULTS_TEXT = "no matching values were found";
export const NO_RESULTS_MARKER = new RegExp(NO_RESULTS_TEXT, "iu");
export const SCAN_BOUND_MS = 45_000;
const SETTLEMENT_DIAGNOSTIC_BOUND_MS = 1_000;

export const NOT_INDETERMINATE_SETTLEMENT = Object.freeze({
  state: "not-attempted" as const,
  cause: "not-indeterminate-settlement" as const,
});
const SETTLEMENT_CAPTURE_FAILED = Object.freeze({
  state: "capture-failed" as const,
  cause: "page-evaluation-failed" as const,
});

type SsSmartHrSettlementObservation = Readonly<{
  resultRowCount: number;
  resultRowVisible: boolean;
  noResultsCount: number;
  noResultsVisible: boolean;
  receiptCount: number;
  receiptVisible: boolean;
}>;

const hasVisibleSsSmartHrSettlementSignal = (selectors: Readonly<{
  resultRow: string;
  receipt: string;
  noResultsText: string;
}>): boolean => {
  for (const node of [
    ...document.querySelectorAll(selectors.resultRow),
    ...document.querySelectorAll(selectors.receipt),
  ]) {
    const style = window.getComputedStyle(node);
    const bounds = node.getBoundingClientRect();
    if (style.visibility !== "hidden"
      && style.display !== "none"
      && bounds.width > 0
      && bounds.height > 0) return true;
  }
  const visibleBodyText = document.body?.innerText.toLowerCase() ?? "";
  return visibleBodyText.includes(selectors.noResultsText);
};

async function observeSsSmartHrSettlement(
  assertCurrent: () => void,
  resultRows: Locator,
  noResults: Locator,
  receipt: Locator,
): Promise<SsSmartHrSettlementObservation> {
  assertCurrent();
  const [
    resultRowCount,
    resultRowVisible,
    noResultsCount,
    noResultsVisible,
    receiptCount,
    receiptVisible,
  ] = await Promise.all([
    resultRows.count(),
    resultRows.first().isVisible(),
    noResults.count(),
    noResults.first().isVisible(),
    receipt.count(),
    receipt.first().isVisible(),
  ]);
  assertCurrent();
  return {
    resultRowCount,
    resultRowVisible,
    noResultsCount,
    noResultsVisible,
    receiptCount,
    receiptVisible,
  };
}

const captureSsSmartHrSettlementDiagnostic = (selectors: Readonly<{
  criteriaBanner: string;
  resultRow: string;
  errorRegion: string;
  searchButton: string;
}>): unknown => {
  const banner = document.querySelector(selectors.criteriaBanner);
  const diagnostic = {
    classifyBanner() {
      const bannerText = banner?.textContent?.trim();
      return banner === null
        ? "absent"
        : bannerText !== undefined && /no matching values were found/iu.test(bannerText)
          ? "no-match"
          : bannerText !== undefined && /\b\d+\s+results?\b/iu.test(bannerText)
            ? "positive-count"
            : "other";
    },
  };
  const bannerClassification = diagnostic.classifyBanner();
  const searchButton = document.querySelector(selectors.searchButton);
  const searchStyle = searchButton === null ? undefined : window.getComputedStyle(searchButton);
  const searchBounds = searchButton?.getBoundingClientRect();
  return {
    state: "captured",
    banner: bannerClassification,
    oldRowCount: document.querySelectorAll(selectors.resultRow).length,
    route: window.location.pathname.includes("/c/UC_EXTENSIONS.UC_SS_TBH.GBL")
      ? "ss-smart-hr-search"
      : "other",
    iframeCount: document.querySelectorAll("iframe").length,
    errorRegionCount: [...document.querySelectorAll(selectors.errorRegion)]
      .filter((node) => node.textContent?.trim().length !== 0).length,
    searchVisible: searchStyle !== undefined
      && searchStyle.visibility !== "hidden"
      && searchStyle.display !== "none"
      && searchBounds !== undefined
      && searchBounds.width > 0
      && searchBounds.height > 0,
    searchEnabled: searchButton instanceof HTMLButtonElement
      || searchButton instanceof HTMLInputElement
      ? !searchButton.disabled
      : searchButton !== null && searchButton.getAttribute("aria-disabled") !== "true",
  };
};

async function evaluateSsSmartHrSettlementDiagnostic(
  assertCurrent: () => void,
  page: Page,
  selectors: Readonly<{
    criteriaBanner: string;
    resultRow: string;
    errorRegion: string;
    searchButton: string;
  }>,
): Promise<unknown> {
  let cancelBound = (): void => undefined;
  const diagnosticTimedOut = new Promise<never>((_resolve, reject) => {
    const handle = setTimeout(() => {
      reject(new Error(
        `the SS Smart HR settlement diagnostic did not settle within `
        + `${String(SETTLEMENT_DIAGNOSTIC_BOUND_MS)}ms`,
      ));
    }, SETTLEMENT_DIAGNOSTIC_BOUND_MS);
    cancelBound = (): void => { clearTimeout(handle); };
  });
  try {
    assertCurrent();
    const result = await Promise.race([
      page.evaluate(captureSsSmartHrSettlementDiagnostic, selectors),
      diagnosticTimedOut,
    ]);
    assertCurrent();
    return result;
  } finally {
    cancelBound();
  }
}

export class FindingReadRefusal extends Error {
  constructor(readonly operatorReason: string, message = operatorReason) { super(message); }
}

type FindingSearch =
  | Readonly<{ state: "empty" | "rows" | "single-detail" }>
  | Readonly<{ state: "unreadable"; reason: string; diagnostic: UcpathSsSmartHrSettlementDiagnostic }>;

export const failureReason = (error: unknown): string =>
    "the SS Smart HR transaction scan failed: "
    + (error instanceof Error ? error.message : String(error));

async function enterSearch(assertCurrent: () => void, page: Page, emplId: Eid) {
  assertCurrent();
  await page.goto(UCPATH_HIRE_UI.searchUrl, { waitUntil: "domcontentloaded", timeout: SCAN_BOUND_MS });
  assertCurrent();
  recordBrowserAction("opened", "ucpath.smart-hr.search");
  assertCurrent();
  await waitForUcpathState(assertCurrent, page, UCPATH_SS_SMART_HR_SEARCH_READY);
  assertCurrent();
  await UCPATH_HIRE_UI.clearSearch(page).click({ timeout: SCAN_BOUND_MS });
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SS_SMART_HR_SEARCH_EID_INPUT).fill(emplId);
  assertCurrent();
  recordBrowserAction("typed", UCPATH_SS_SMART_HR_SEARCH_EID_INPUT, emplId);
  assertCurrent();
  await page.locator(DRIVER_ANCHOR.searchEmplIdOperator).selectOption(EQUALS_OPERATOR);
  assertCurrent();
  recordBrowserAction("selected", "ucpath.smart-hr.search-operator", EQUALS_OPERATOR);
}

export async function requireEmployeeQuery(page: Page, emplId: Eid) {
  await requireSearchCriteria(page, emplId, "");
  const operator = page.locator(DRIVER_ANCHOR.searchEmplIdOperator);
  if (await operator.inputValue() !== EQUALS_OPERATOR || (await operator.locator("option:checked").innerText()).trim() !== "Equals") {
    throw new FindingReadRefusal("Review the employee ID search in UCPath.");
  }
}

function requireFreshSearch(beforeSearch: SsSmartHrSettlementObservation) {
  if (
    beforeSearch.resultRowCount !== 0
    || beforeSearch.noResultsCount !== 0
    || beforeSearch.receiptCount !== 0
  ) {
    throw new FindingReadRefusal(
      "the SS Smart HR page exposed settlement markers before the current search was submitted "
      + `(result rows: ${String(beforeSearch.resultRowCount)}, no-results markers: `
      + `${String(beforeSearch.noResultsCount)}, transaction-id controls: `
      + `${String(beforeSearch.receiptCount)}); refusing stale response authority`,
    );
  }
}

function settledSearch(afterSearch: SsSmartHrSettlementObservation): FindingSearch {
  if (afterSearch.resultRowCount > 0 && !afterSearch.resultRowVisible) {
    throw new FindingReadRefusal("the SS Smart HR search exposed result rows but none were visible");
  }
  if (afterSearch.noResultsCount > 0) {
    if (afterSearch.noResultsCount !== 1 || !afterSearch.noResultsVisible) {
      throw new FindingReadRefusal(
        `the SS Smart HR search exposed ${String(afterSearch.noResultsCount)} no-results markers; `
        + "exactly one visible marker is required",
      );
    }
  }
  if (afterSearch.receiptCount > 0) {
    if (afterSearch.receiptCount !== 1 || !afterSearch.receiptVisible) {
      throw new FindingReadRefusal(
        `the SS Smart HR auto-drilled detail exposed ${String(afterSearch.receiptCount)} `
        + "transaction-id controls; exactly one visible control is required",
      );
    }
  }
  const settledStates = [
    ...(afterSearch.resultRowCount > 0 ? ["rows" as const] : []),
    ...(afterSearch.noResultsCount > 0 ? ["empty" as const] : []),
    ...(afterSearch.receiptCount > 0 ? ["single-detail" as const] : []),
  ];
  const [state] = settledStates;
  if (state === undefined || settledStates.length !== 1) {
    throw new FindingReadRefusal(
      `the SS Smart HR search settled in ${String(settledStates.length)} states `
      + `(result rows: ${String(afterSearch.resultRowCount)}, no-results markers: `
      + `${String(afterSearch.noResultsCount)}, transaction-id controls: `
      + `${String(afterSearch.receiptCount)}); `
      + "exactly one is required",
    );
  }
  return { state };
}

async function searchTimeout(assertCurrent: () => void, page: Page, error: Error): Promise<FindingSearch> {
  const settlementError = new Error(
    "the SS Smart HR search rendered neither a result row, an auto-drilled transaction detail, "
    + `nor PeopleSoft's no-results marker within ${String(SCAN_BOUND_MS)}ms`,
    { cause: error },
  );
  let diagnostic: UcpathSsSmartHrSettlementDiagnostic;
  try {
    const searchButton = ucpathElementById(UCPATH_SS_SMART_HR_SEARCH_BUTTON).locator;
    if (searchButton.kind !== "css") {
      throw new Error(
        "the SS Smart HR Search button diagnostic requires its proven CSS anchor",
        { cause: error },
      );
    }
    assertCurrent();
    diagnostic = UcpathSsSmartHrSettlementDiagnosticSchema.parse(
      await evaluateSsSmartHrSettlementDiagnostic(assertCurrent, page, {
        criteriaBanner: DRIVER_ANCHOR.searchCriteriaBanner,
        resultRow: DRIVER_ANCHOR.searchResultRow,
        errorRegion: DRIVER_ANCHOR.errorBanner,
        searchButton: searchButton.selector,
      },
    ));
  } catch {
    assertCurrent();
    diagnostic = SETTLEMENT_CAPTURE_FAILED;
  }
  assertCurrent();
  return { state: "unreadable", reason: failureReason(settlementError), diagnostic };
}

export async function searchFindings(assertCurrent: () => void, page: Page, emplId: Eid): Promise<FindingSearch> {
  await enterSearch(assertCurrent, page, emplId);
  const autoDrilledReceipt = resolveUcpathElement(
    page,
    UCPATH_SS_SMART_HR_RECEIPT_DISPLAY,
  );
  const resultRows = page.locator(DRIVER_ANCHOR.searchResultRow);
  const noResults = page.getByText(NO_RESULTS_MARKER);
  assertCurrent();
  const beforeSearch = await observeSsSmartHrSettlement(assertCurrent,
    resultRows,
    noResults,
    autoDrilledReceipt,
  );
  requireFreshSearch(beforeSearch);
  const receiptRecipe = ucpathElementById(UCPATH_SS_SMART_HR_RECEIPT_DISPLAY).locator;
  if (receiptRecipe.kind !== "css") {
    throw new Error("the SS Smart HR receipt settlement signal requires its proven CSS anchor");
  }
  assertCurrent();
  await requireEmployeeQuery(page, emplId);
  assertCurrent();
  await resolveUcpathElement(page, UCPATH_SS_SMART_HR_SEARCH_BUTTON).click();
  assertCurrent();
  recordBrowserAction("clicked", UCPATH_SS_SMART_HR_SEARCH_BUTTON);
  try {
    assertCurrent();
    await page.waitForFunction(hasVisibleSsSmartHrSettlementSignal, {
      resultRow: DRIVER_ANCHOR.searchResultRow,
      receipt: receiptRecipe.selector,
      noResultsText: NO_RESULTS_TEXT,
    }, { timeout: SCAN_BOUND_MS, polling: 50 });
  } catch (error) {
    assertCurrent();
    if (!(error instanceof Error && error.name === "TimeoutError")) {
      throw error;
    }
    return searchTimeout(assertCurrent, page, error);
  }
  assertCurrent();
  const afterSearch = await observeSsSmartHrSettlement(assertCurrent,
    resultRows,
    noResults,
    autoDrilledReceipt,
  );
  return settledSearch(afterSearch);
}
