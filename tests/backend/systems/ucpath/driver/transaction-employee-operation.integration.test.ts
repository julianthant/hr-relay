import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readTransactionEmployeeOnPage } from "../../../../../src/backend/systems/ucpath/driver/transaction-employee-operation.js";
import * as registry from "../../../../../src/backend/systems/ucpath/driver/registry-locators.js";
import { UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID } from "../../../../../src/models/ui/ucpath-transaction-findings.js";
import { processEidPageHtml } from "../../../../support/fixtures/process-eid-page.js";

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
it("refuses a transaction cell that changes between binding and opening", async () => {
  const page = await browser.newPage();
  const cell = registry.resolveUcpathFindingIndexedElement(page, UCPATH_SS_SMART_HR_RESULT_TRANSACTION_ID, 0);
  const resolve = vi.spyOn(registry, "resolveUcpathFindingIndexedElement").mockReturnValueOnce(cell);
  try {
    const read = cell.innerText.bind(cell);
    vi.spyOn(cell, "innerText").mockImplementationOnce(async () => {
      const original = await read();
      await cell.evaluate(node => { node.textContent = "T009000002"; });
      return original;
    });
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml("grid") }));
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" })).rejects.toThrow(/changed before opening/u);
    expect(await page.locator("tr").count()).toBe(1);
  } finally {
    resolve.mockRestore();
    await page.close();
  }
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
