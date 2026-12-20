import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readTransactionEmployeeOnPage } from "../../../../../src/backend/systems/ucpath/driver/transaction-employee-operation.js";
import { processEidPageHtml } from "../../../../support/fixtures/process-eid-page.js";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });
it.each(["found", "grid", "paged", "delayed", "pending", "not-found"] as const)("reads the exact transaction from synthetic %s", async mode => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml(mode) }));
    const result = await readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" });
    expect(result).toMatchObject(mode === "not-found" ? { state: "not-found", transactionNumber: "T009000001" }
      : { state: "found", transactionNumber: "T009000001", ucpathName: "Jordan Sampleworker", emplId: mode === "pending" ? null : "10000001" });
  } finally { await page.close(); }
});
it.each(["multiple", "wrong", "conflicting", "stale", "hidden-duplicate", "incomplete"] as const)("refuses synthetic %s transaction evidence", async mode => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: processEidPageHtml(mode) }));
    await expect(readTransactionEmployeeOnPage(() => {}, page, { transactionNumber: "T009000001" })).rejects.toThrow();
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
