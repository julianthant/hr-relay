import type { Locator, Page } from "playwright";
import { systemClock } from "../../../../rules/time/clock.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { Eid, ElementId } from "../../../../rules/identity/ids.js";
import { UcpathExactTransactionInput, UcpathExactTransactionResult } from "../../../../models/systems/ucpath/read-exact-transaction.js";
import type { UcpathExactTransactionRead } from "../../../../models/systems/ucpath/read-exact-transaction.js";
import { ucpathUnsupportedApprovalStatusScan } from "../../../../models/systems/ucpath/search-transactions.js";
import { assertSingleSubject, readTerminationJob } from "./termination-job.js";
import {
  UcpathTransactionScanSchema, holdsTerminationFiling, isClassifiedTransaction, isUcpathTerminationAction, type UcpathTerminationEmploymentRecordObservation,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type { UcpathSsSmartHrSettlementDiagnostic, UcpathTransactionScan } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import {
  UCPATH_SS_SMART_HR_RECEIPT_DISPLAY,
  UCPATH_SS_SMART_HR_APPROVAL_STATUS_DISPLAY,
  UcpathApprovalStatusSchema,
} from "../../../../models/ui/ucpath-ss-smart-hr.js";
import {
  resolveUcpathFindingIndexedElement,
  resolveUcpathFindingElement,
  ucpathFindingElementById,
  waitForUcpathFindingState,
  resolveUcpathElement,
} from "./registry-locators.js";
import {
  UCPATH_SS_SMART_HR_FINDINGS_LIST_READY,
  UCPATH_SS_SMART_HR_FINDINGS_DETAIL_READY,
  UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID,
  UCPATH_SS_SMART_HR_RESULT_EID,
  UCPATH_SS_SMART_HR_RESULT_NAME,
  UCPATH_SS_SMART_HR_RESULT_DRILL_IN,
  UCPATH_SS_SMART_HR_RESULT_COUNTER,
  UCPATH_SS_SMART_HR_RESULTS_VIEW_ALL,
  UCPATH_SS_SMART_HR_DETAIL_REQUESTED,
  UCPATH_SS_SMART_HR_DETAIL_NAME,
  UCPATH_SS_SMART_HR_DETAIL_ACTION,
  UCPATH_SS_SMART_HR_DETAIL_START_DATE,
  UCPATH_SS_SMART_HR_RETURN_TO_LIST,
  UcpathTransactionFindingsSchema,
} from "../../../../models/ui/ucpath-transaction-findings.js";
import type { UcpathTransactionFindings, UcpathTransactionFinding } from "../../../../models/ui/ucpath-transaction-findings.js";
import {
  DRIVER_ANCHOR, NO_RESULTS_MARKER, SCAN_BOUND_MS, NOT_INDETERMINATE_SETTLEMENT,
  FindingReadRefusal, failureReason, requireEmployeeQuery, searchFindings,
} from "./transaction-search.js";

const TRANSACTION_ID = /^T\d{6,}$/u;
export const SEARCH_CAP_REASON = "the SS Smart HR transaction search reached its 300-row cap";
export async function textOf(assertCurrent: () => void, locator: Locator): Promise<string> {
  assertCurrent();
  const isFormControl = await locator.evaluate(
    (node) => node instanceof HTMLInputElement
      || node instanceof HTMLTextAreaElement
      || node instanceof HTMLSelectElement,
  );
  assertCurrent();
  const value = isFormControl ? await locator.inputValue() : await locator.innerText();
  assertCurrent();
  return value.trim();
}

type FindingBinding = Readonly<{ transactionId: string; emplId: Eid; displayedName: string; index: number }>;

async function visibleText(assertCurrent: () => void, locator: Locator): Promise<string> {
  assertCurrent();
  if (await locator.count() !== 1 || !await locator.isVisible()) {
    throw new Error("the SS Smart HR finding requires exactly one visible control");
  }
  return textOf(assertCurrent, locator);
}

async function readFindingCounter(assertCurrent: () => void, page: Page): Promise<{ last: number; total: number }> {
  const counter = await visibleText(assertCurrent, resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_RESULT_COUNTER));
  const match = /^(\d+)-(\d+) of (\d+)$/u.exec(counter);
  if (match === null) throw new Error("the SS Smart HR result counter is malformed");
  const first = Number(match[1]);
  const last = Number(match[2]);
  const total = Number(match[3]);
  if (first !== 1 || last < 1 || total < last || total > 300) {
    throw new Error("the SS Smart HR result counter range is not authoritative");
  }
  assertCurrent();
  const count = await page.locator(DRIVER_ANCHOR.searchResultRow).count();
  if (count !== last) throw new Error("the SS Smart HR result counter disagrees with its rows");
  return { last, total };
}

export async function ensureCompleteFindingList(assertCurrent: () => void, page: Page, expectedReported?: number): Promise<number> {
  await waitForUcpathFindingState(assertCurrent, page, UCPATH_SS_SMART_HR_FINDINGS_LIST_READY);
  assertCurrent();
  if (await resolveUcpathElement(page, UCPATH_SS_SMART_HR_RECEIPT_DISPLAY).count() !== 0
    || await page.getByText(NO_RESULTS_MARKER).count() !== 0) {
    throw new Error("the SS Smart HR finding list has ambiguous detail or empty markers");
  }
  let counter = await readFindingCounter(assertCurrent, page);
  const reported = counter.total;
  if (expectedReported !== undefined && reported !== expectedReported) {
    throw new Error("the SS Smart HR result count changed after returning from detail");
  }
  if (counter.last < reported) {
    const viewAll = resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_RESULTS_VIEW_ALL);
    await visibleText(assertCurrent, viewAll);
    assertCurrent();
    const expansionDeadline = systemClock.monotonicMs() + SCAN_BOUND_MS;
    await viewAll.click();
    assertCurrent();
    recordBrowserAction("clicked", UCPATH_SS_SMART_HR_RESULTS_VIEW_ALL);
    await page.getByText(new RegExp(`^1-${String(reported)} of ${String(reported)}$`, "u"), { exact: true })
      .waitFor({ state: "visible", timeout: Math.max(1, expansionDeadline - systemClock.monotonicMs()) });
    assertCurrent();
    await resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_EID, reported - 1)
      .waitFor({ state: "visible", timeout: Math.max(1, expansionDeadline - systemClock.monotonicMs()) });
    assertCurrent();
    await waitForUcpathFindingState(assertCurrent, page, UCPATH_SS_SMART_HR_FINDINGS_LIST_READY);
    counter = await readFindingCounter(assertCurrent, page);
    if (counter.total !== reported || counter.last !== reported) {
      throw new Error("the SS Smart HR result expansion stalled or changed its count");
    }
  }
  return reported;
}

async function readFindingList(assertCurrent: () => void, page: Page, emplId: Eid, expectedReported?: number): Promise<{
  reported: number; bindings: readonly FindingBinding[];
}> {
  const reported = await ensureCompleteFindingList(assertCurrent, page, expectedReported);
  const bindings: FindingBinding[] = [];
  const rows = await page.locator(DRIVER_ANCHOR.searchResultRow).all();
  for (const [index, row] of rows.entries()) {
    assertCurrent();
    if (!await row.isVisible()) throw new Error("the SS Smart HR result row was not visible");
    const readCell = async (id: ElementId) => {
      const element = ucpathFindingElementById(id);
      if (element.locator.kind !== "indexed-css") throw new Error("finding cells require indexed recipes");
      return visibleText(assertCurrent, row.locator(`${element.locator.selectorPrefix}${String(index)}${element.locator.selectorSuffix}`));
    };
    const transactionId = await readCell(UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID);
    const rowEid = EidSchema.parse(await readCell(UCPATH_SS_SMART_HR_RESULT_EID));
    const displayedName = await readCell(UCPATH_SS_SMART_HR_RESULT_NAME);
    if (!TRANSACTION_ID.test(transactionId) || rowEid !== emplId || displayedName.length === 0) {
      throw new FindingReadRefusal(
        "the SS Smart HR result employee identity does not match the requested subject",
        "the SS Smart HR result identity does not match the requested subject",
      );
    }
    await readCell(UCPATH_SS_SMART_HR_RESULT_DRILL_IN);
    bindings.push({ transactionId, emplId: rowEid, displayedName, index });
  }
  if (bindings.length !== reported || new Set(bindings.map(row => row.transactionId)).size !== reported) {
    throw new Error("the SS Smart HR result set is missing rows or repeats transaction IDs");
  }
  const finalCounter = await readFindingCounter(assertCurrent, page);
  if (finalCounter.total !== reported || finalCounter.last !== reported) throw new Error("the SS Smart HR result count changed");
  for (const binding of bindings) {
    const transactionId = await visibleText(assertCurrent, resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, binding.index));
    const emplId = await visibleText(assertCurrent, resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_EID, binding.index));
    const displayedName = await visibleText(assertCurrent, resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_NAME, binding.index));
    if (transactionId !== binding.transactionId || emplId !== binding.emplId || displayedName !== binding.displayedName) {
      throw new FindingReadRefusal("the SS Smart HR finding row mutated while binding its identity");
    }
  }
  return { reported, bindings };
}

const findingSet = (rows: readonly FindingBinding[]): string => JSON.stringify(
  rows.map(({ transactionId, emplId, displayedName }) => [transactionId, emplId, displayedName]).sort(),
);
const normalizedName = (name: string): string => name.trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");

async function returnToFindingList(assertCurrent: () => void, page: Page, emplId: Eid): Promise<void> {
  const back = resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_RETURN_TO_LIST);
  await visibleText(assertCurrent, back);
  assertCurrent();
  await back.click();
  assertCurrent();
  recordBrowserAction("clicked", UCPATH_SS_SMART_HR_RETURN_TO_LIST);
  await waitForUcpathFindingState(assertCurrent, page, UCPATH_SS_SMART_HR_FINDINGS_LIST_READY);
  await page.locator(DRIVER_ANCHOR.searchResultRow).first().waitFor({ state: "visible", timeout: SCAN_BOUND_MS });
  assertCurrent();
  await requireEmployeeQuery(page, emplId);
  assertCurrent();
}

async function openFindingDetail(assertCurrent: () => void, page: Page, binding: FindingBinding) {
  const rowId = await visibleText(assertCurrent, resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, binding.index));
  const rowEid = await visibleText(assertCurrent, resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_EID, binding.index));
  const rowName = await visibleText(assertCurrent, resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_NAME, binding.index));
  if (rowId !== binding.transactionId || rowEid !== binding.emplId || rowName !== binding.displayedName) {
    throw new FindingReadRefusal("the SS Smart HR bound identity changed before clicking its drill-in");
  }
  const link = resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_DRILL_IN, binding.index);
  await visibleText(assertCurrent, link);
  assertCurrent();
  await link.click();
  assertCurrent();
  recordBrowserAction("clicked", UCPATH_SS_SMART_HR_RESULT_DRILL_IN);
  const receipt = resolveUcpathElement(page, UCPATH_SS_SMART_HR_RECEIPT_DISPLAY);
  await receipt.waitFor({ state: "visible", timeout: SCAN_BOUND_MS });
  await waitForUcpathFindingState(assertCurrent, page, UCPATH_SS_SMART_HR_FINDINGS_DETAIL_READY);
  const transactionId = await visibleText(assertCurrent, receipt);
  const displayedName = await visibleText(assertCurrent, resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_DETAIL_NAME));
  if (transactionId !== binding.transactionId || normalizedName(displayedName) !== normalizedName(binding.displayedName)) {
    throw new FindingReadRefusal(
      "the SS Smart HR detail identity differs from its bound result row",
      "the SS Smart HR detail identity differs from its bound result row: "
      + `UCPath rendered transaction ${JSON.stringify(transactionId)} for bound transaction ${JSON.stringify(binding.transactionId)}; `
      + "refusing to read one transaction as another",
    );
  }
  recordBrowserAction("opened", "ucpath.smart-hr.transaction-detail");
  return {
    transactionId, displayedName,
    async assertIdentity() {
      if (await visibleText(assertCurrent, receipt) !== transactionId
        || normalizedName(await visibleText(assertCurrent, resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_DETAIL_NAME))) !== normalizedName(binding.displayedName)) {
        throw new FindingReadRefusal("the SS Smart HR detail identity changed while reading");
      }
    },
  };
}

async function readTransactionDisplay(assertCurrent: () => void, page: Page) {
  const status = await visibleText(assertCurrent, resolveUcpathElement(page, UCPATH_SS_SMART_HR_APPROVAL_STATUS_DISPLAY));
  const requested = await visibleText(assertCurrent, resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_DETAIL_REQUESTED));
  return { status, requested };
}

async function readFindingDetail(assertCurrent: () => void, page: Page, binding: FindingBinding): Promise<UcpathTransactionFinding> {
  const detail = await openFindingDetail(assertCurrent, page, binding);
  const { status, requested } = await readTransactionDisplay(assertCurrent, page);
  const action = await visibleText(assertCurrent, resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_DETAIL_ACTION));
  const startDate = await visibleText(assertCurrent, resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_DETAIL_START_DATE));
  await detail.assertIdentity();
  const approvalStatus = UcpathApprovalStatusSchema.safeParse(status);
  if (!approvalStatus.success) throw new FindingReadRefusal(ucpathUnsupportedApprovalStatusScan);
  return { transactionId: detail.transactionId, emplId: binding.emplId, displayedName: detail.displayedName,
    approvalStatus: approvalStatus.data, submittedAt: requested, action, startDate, detailVerified: true };
}

function unreadableFindings(
  input: Readonly<{ emplId: Eid }>,
  observedAt: string,
  reason: string,
  diagnostic: UcpathSsSmartHrSettlementDiagnostic,
): UcpathTransactionFindings {
  return UcpathTransactionFindingsSchema.parse({
    state: "unreadable",
    emplId: input.emplId,
    reason,
    diagnostic,
    observedAt,
  });
}

type JobRead = { effectiveDate: string; records: UcpathTerminationEmploymentRecordObservation[] };

async function leaveFindingDetail(
  assertCurrent: () => void, page: Page, row: UcpathTransactionFinding, job?: JobRead,
) {
  if (!job) return returnToFindingList(assertCurrent, page, row.emplId);
  await assertSingleSubject(assertCurrent, page);
  if (!isClassifiedTransaction(row, job.effectiveDate)) throw new Error("Review the UCPath transaction date and action.");
  if (row.startDate !== job.effectiveDate || !isUcpathTerminationAction(row.action)) return returnToFindingList(assertCurrent, page, row.emplId);
  job.records.push(await readTerminationJob(assertCurrent, page, row));
  const refreshed = await searchFindings(assertCurrent, page, row.emplId);
  if (refreshed.state === "single-detail") await returnToFindingList(assertCurrent, page, row.emplId);
  else if (refreshed.state !== "rows") throw new Error("Review the UCPath transaction list.");
}

export async function readTransactionFindingsOnPage(
  assertCurrent: () => void,
  page: Page,
  input: Readonly<{ emplId: Eid; job?: JobRead }>,
  observedAt: string,
): Promise<UcpathTransactionFindings> {
  const rows: UcpathTransactionFinding[] = [];
  try {
    const search = await searchFindings(assertCurrent, page, input.emplId);
    if (search.state === "unreadable") return unreadableFindings(input, observedAt, search.reason, search.diagnostic);
    if (search.state === "empty") {
      assertCurrent();
      return UcpathTransactionFindingsSchema.parse({
        state: "read", emplId: input.emplId, rows: [], scannedRowCount: 0,
        completeness: { state: "complete", reportedRowCount: 0 },
        observedAt, source: "ss-smart-hr-list-and-detail",
      });
    }
    if (search.state === "single-detail") await returnToFindingList(assertCurrent, page, input.emplId);
    const initial = await readFindingList(assertCurrent, page, input.emplId);
    const originalSet = findingSet(initial.bindings);
    for (const binding of initial.bindings) {
      const row = await readFindingDetail(assertCurrent, page, binding);
      rows.push(row);
      await leaveFindingDetail(assertCurrent, page, row, input.job);
      await ensureCompleteFindingList(assertCurrent, page, initial.reported);
    }
    const final = await readFindingList(assertCurrent, page, input.emplId, initial.reported);
    if (findingSet(final.bindings) !== originalSet) {
      throw new Error("the SS Smart HR result set changed after returning from detail");
    }
    assertCurrent();
    return UcpathTransactionFindingsSchema.parse({
      state: "read", emplId: input.emplId, rows, scannedRowCount: rows.length,
      completeness: initial.reported === 300
        ? { state: "incomplete", reason: "search-cap", reportedRowCount: 300 }
        : { state: "complete", reportedRowCount: initial.reported },
      observedAt, source: "ss-smart-hr-list-and-detail",
    });
  } catch (error) {
    assertCurrent();
    const reason = input.job && rows.some(holdsTerminationFiling) ? "PENDING_TERMINATIONS" : failureReason(error);
    return unreadableFindings(input, observedAt, reason, NOT_INDETERMINATE_SETTLEMENT);
  }
}

function exactResult(
  { status, requested }: Awaited<ReturnType<typeof readTransactionDisplay>>,
): UcpathExactTransactionRead {
  const state = status === "Error" || status === "Pushed Back" ? "not-saved"
    : status === "Withdrawn" ? "withdrawn" : status === "Denied" ? "denied" : "saved";
  const parsed = UcpathExactTransactionResult.safeParse({ state, status, savedDate: requested });
  if (parsed.success) return parsed.data;
  return exactUnreadable(parsed.error.issues.some(issue => issue.path[0] === "status")
    ? "the SS Smart HR transaction detail showed an unsupported approval status"
    : "the SS Smart HR transaction detail showed an invalid Requested timestamp");
}

const exactUnreadable = (reason: string) => ({ state: "unreadable" as const, reason, diagnostic: NOT_INDETERMINATE_SETTLEMENT });

export async function readExactTransactionOnPage(
  assertCurrent: () => void,
  page: Page,
  input: UcpathExactTransactionInput,
): Promise<UcpathExactTransactionRead> {
  const { emplId, transactionNumber } = UcpathExactTransactionInput.parse(input);
  let pageFailureReason = "the SS Smart HR search could not settle";
  try {
    const search = await searchFindings(assertCurrent, page, emplId);
    if (search.state === "unreadable") return search;
    if (search.state === "empty") return { state: "transaction-not-found" };
    pageFailureReason = "the SS Smart HR result list could not be read";
    if (search.state === "single-detail") await returnToFindingList(assertCurrent, page, emplId);
    const { reported, bindings } = await readFindingList(assertCurrent, page, emplId);
    const match = bindings.find(row => row.transactionId === transactionNumber);
    if (match === undefined) {
      return reported === 300 ? exactUnreadable(SEARCH_CAP_REASON) : { state: "transaction-not-found" };
    }
    pageFailureReason = "the SS Smart HR transaction detail could not be read";
    const detail = await openFindingDetail(assertCurrent, page, match);
    const { status, requested } = await readTransactionDisplay(assertCurrent, page);
    await detail.assertIdentity();
    return exactResult({ status, requested });
  } catch (error) {
    assertCurrent();
    return exactUnreadable(error instanceof FindingReadRefusal ? error.operatorReason : pageFailureReason);
  }
}

export async function scanTerminationTransactionsOnPage(
  assertCurrent: () => void,
  page: Page,
  input: Readonly<{ emplId: Eid; transactionId?: string; effectiveDate?: string }>,
  observedAt: string,
): Promise<UcpathTransactionScan> {
  const records: UcpathTerminationEmploymentRecordObservation[] = [];
  const query = input.effectiveDate === undefined ? { emplId: input.emplId }
    : { emplId: input.emplId, job: { effectiveDate: input.effectiveDate, records } };
  const findings = await readTransactionFindingsOnPage(assertCurrent, page, query, observedAt);
  if (findings.state === "unreadable") return UcpathTransactionScanSchema.parse(findings);
  if (findings.completeness.state !== "complete") {
    return UcpathTransactionScanSchema.parse({ state: "unreadable", emplId: input.emplId,
      reason: SEARCH_CAP_REASON,
      diagnostic: NOT_INDETERMINATE_SETTLEMENT, observedAt });
  }
  const rows = findings.rows.filter(row => input.transactionId === undefined || row.transactionId === input.transactionId)
    .map(({ transactionId, emplId, displayedName, action, approvalStatus, startDate }) => ({ transactionId, emplId, displayedName, action, approvalStatus, startDate }));
  return UcpathTransactionScanSchema.parse({
    state: "read", emplId: input.emplId, rows, scannedRowCount: rows.length, observedAt,
    ...(records.length === 0 ? {} : { employmentRecords: records }),
  });
}
