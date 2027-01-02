import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readTransactionEmployeeOnPage } from "../../../../../src/backend/systems/ucpath/driver/transaction-employee-operation.js";
import * as registry from "../../../../../src/backend/systems/ucpath/driver/registry-locators.js";
import { UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID } from "../../../../../src/models/ui/ucpath-transaction-findings.js";
import { matchEmployeeTask } from "../../../../../src/workflows/process-eid-row/tasks/match-employee.js";
import { processEidPageHtml } from "../../../../support/fixtures/process-eid-page.js";
import { processEidContext, processEidRow } from "../../../../support/fixtures/process-eid.js";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });
it.each(["found", "grid", "paged", "delayed", "transient", "pending", "not-found"] as const)("reads the exact transaction from synthetic %s", async mode => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml(mode) }));
    const result = await readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" });
    expect(result).toMatchObject(mode === "not-found" ? { state: "not-found", transactionNumber: "T009000001" }
      : { state: "found", transactionNumber: "T009000001", ucpathName: "Jordan Sampleworker", emplId: mode === "pending" ? null : "10000001" });
  } finally { await page.close(); }
});
it.each([
  { label: "an invented word break", ucpathName: "Jordan\uFEFFSampleworker", state: "unresolved", emplId: null },
  { label: "an exact two-token match", ucpathName: "Jordan Sample\uFEFFworker", state: "found", emplId: "10000001" },
])("ignores U+FEFF in a UCPath hire name for $label", async ({ ucpathName, state, emplId }) => {
  const page = await browser.newPage();
  try {
    const body = processEidPageHtml("found").replaceAll(processEidRow.livedName, ucpathName);
    await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body }));
    const lookup = await readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: processEidRow.transactionNumber });
    expect(lookup).toMatchObject({ state: "found", ucpathName });
    const input = matchEmployeeTask.contract.input.parse({ row: processEidRow, lookup });
    const result = await matchEmployeeTask.impl.run({ input, ctx: processEidContext() });
    expect(result).toMatchObject({ state, emplId });
  } finally {
    await page.close();
  }
});
it("waits past a stale no-match banner for the fresh exact detail", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("stale-transition") }));
    const result = await readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" });
    expect(result).toMatchObject({
      state: "found", transactionNumber: "T009000001", ucpathName: "Jordan Sampleworker", emplId: "10000001",
    });
  } finally {
    await page.close();
  }
});
it("waits past processing and a transient idle banner for the fresh exact detail", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("processing-transition") }));
    const result = await readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" });
    expect(result).toMatchObject({
      state: "found", transactionNumber: "T009000001", ucpathName: "Jordan Sampleworker", emplId: "10000001",
    });
  } finally {
    await page.close();
  }
});
it("refuses an unproven empty banner within one response budget", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("unproven-empty") }));
    const monotonicMs = vi.fn().mockReturnValue(45_000).mockReturnValueOnce(0).mockReturnValueOnce(44_900);
    const wait = vi.spyOn(page, "waitForFunction");
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" }, { monotonicMs }))
      .rejects.toThrow(/response budget/u);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait.mock.calls[0]?.[2]).toMatchObject({ timeout: 100 });
  } finally {
    await page.close();
  }
});
it("propagates cancellation between search probes", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("unproven-empty") }));
    const wait = vi.spyOn(page, "waitForFunction");
    const assertCurrent = () => {
      if (wait.mock.calls.length > 0) throw new Error("cancelled");
    };
    await expect(readTransactionEmployeeOnPage(assertCurrent, page, { transactionNumber: "T009000001" }))
      .rejects.toThrow("cancelled");
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait.mock.calls[0]?.[2]).toMatchObject({ timeout: 250 });
  } finally {
    await page.close();
  }
});
it.each(["multiple", "wrong", "conflicting", "stale", "hidden-duplicate", "incomplete"] as const)("refuses synthetic %s transaction evidence", async mode => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml(mode) }));
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" })).rejects.toThrow();
  } finally { await page.close(); }
});
it("refuses an exact duplicate next to an alphanumeric cell before opening a row", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("adjacent") }));
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" })).rejects.toThrow(/duplicate exact/u);
    expect(await page.locator("tr").count()).toBe(2);
  } finally { await page.close(); }
});
it("keeps the synthetic search page intact when the search identity is wrong", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(processEidPageHtml("unproven-empty"));
    await page.locator("input").fill("T009000002");
    await expect(page.evaluate(() => {
      document.querySelector("button")?.onclick?.(new PointerEvent("click"));
    })).rejects.toThrow("Wrong search identity");
    expect(await page.getByRole("button", { name: "Search" }).count()).toBe(1);
  } finally {
    await page.close();
  }
});
it.each([
  { index: 0, change: "selected" },
  { index: 1, change: "unselected" },
  { index: 1, change: "counter" },
])("refuses $change grid evidence changing after its binding", async ({ index, change }) => {
  const page = await browser.newPage();
  const cell = registry.resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, index);
  const originalResolve = registry.resolveUcpathFindingIndexedElement;
  const resolve = vi.spyOn(registry, "resolveUcpathFindingIndexedElement").mockImplementation((page, id, row) =>
    id === UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID && row === index ? cell : originalResolve(page, id, row));
  try {
    const read = cell.innerText.bind(cell);
    vi.spyOn(cell, "innerText").mockImplementationOnce(async () => {
      const original = await read();
      if (change === "counter") {
        await page.locator("span").evaluate(node => { node.textContent = "1-2 of 3"; });
      } else {
        await cell.evaluate((node, index) => { node.textContent = index === 0 ? "T009000002" : "T009000001"; }, index);
      }
      return original;
    });
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("grid", 2) }));
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" })).rejects.toThrow(/changed before opening/u);
    expect(await page.locator("tr").count()).toBe(2);
  } finally {
    resolve.mockRestore();
    await page.close();
  }
});
it.each([
  ["#UC_SS_TRANSACT_UC_TRANSACT_ID", "T009000002"],
  ['a[id="NAME$0"]', "Another Person"],
  ["#UC_SS_TRANSACT_APPR_STATUS", "Pending"],
  ["div", "Transaction: T009000001, ID: 10000002, Effdt: 2026-09-28, Unit: SDCMP"],
])("refuses detail changes to %s during the read", async (selector, changedText) => {
  const page = await browser.newPage();
  const routingPattern = /^Transaction:\s*T009000001\s*,\s*ID:/i;
  const routing = page.getByText(routingPattern);
  const getByText = page.getByText.bind(page);
  vi.spyOn(page, "getByText").mockImplementation((text, options) =>
    text instanceof RegExp && text.source === routingPattern.source ? routing : getByText(text, options));
  const changeDetail = () => page.locator(selector).evaluate((node, value) => { node.textContent = value; }, changedText);
  try {
    const evaluate = routing.evaluateAll.bind(routing);
    vi.spyOn(routing, "evaluateAll").mockImplementationOnce(async (callback, argument) => {
      const original = await evaluate(callback, argument);
      await changeDetail();
      return original;
    });
    const read = routing.innerText.bind(routing);
    vi.spyOn(routing, "innerText").mockImplementationOnce(async () => {
      const original = await read();
      await changeDetail();
      return original;
    });
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("found") }));
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" }))
      .rejects.toThrow(/detail changed/u);
  } finally { await page.close(); }
});
it("propagates cancellation before browser navigation", async () => {
  const page = await browser.newPage();
  try {
    await expect(readTransactionEmployeeOnPage(() => { throw new Error("cancelled"); }, page, { transactionNumber: "T009000001" })).rejects.toThrow("cancelled");
    expect(page.url()).toBe("about:blank");
  } finally { await page.close(); }
});
it("refuses a full 300-row search cap before opening even a unique displayed transaction", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("grid", 300) }));
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" })).rejects.toThrow(/300-row cap/u);
    expect(await page.locator("tr").count()).toBe(300);
    expect(await page.getByText("T009000001", { exact: true }).count()).toBe(1);
  } finally { await page.close(); }
});
