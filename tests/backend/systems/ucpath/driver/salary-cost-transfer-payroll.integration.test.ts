import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { Page } from "playwright";
import { it, expect } from "vitest";
import { createSctOperations, unavailableSctOperations } from "../../../../../src/backend/systems/ucpath/driver/salary-cost-transfer-operation.js";
import { payrollExample } from "../../../../../src/models/systems/ucpath/read-sct-payroll.js";
import { selectionExample } from "../../../../../src/models/workflows/salary-cost-transfer/read-selection.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";

async function withPayrollPage(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== "https://payroll.invalid") return route.abort();
      const name = url.pathname === "/form" ? "form" : "payroll";
      return route.fulfill({ path: fileURLToPath(new URL("../../../../support/fixtures/salary-cost-transfer/" + name + ".html", import.meta.url)) });
    });
    await page.goto("https://payroll.invalid/");
    await run(page);
  } finally { await browser.close(); }
}

it.each([false, true])("checks exact Classic payroll selection before Save when the grid changes = %s", async changed => {
  await withPayrollPage(async page => {
    if (changed) await page.evaluate(() => { document.body.dataset.changed = "true"; });
    const driver = createSctOperations(() => undefined, page, manualClock(new Date(payrollExample.observedAt)));
    expect(driver.commitSalaryCostTransfer).toBe(unavailableSctOperations.commitSalaryCostTransfer);
    expect(driver.commitSalaryCostTransfer).toBe(driver.stageSalaryCostTransfer);
    const payroll = driver.readSalaryCostTransferPayroll(payrollExample.request);
    if (changed) await expect(payroll).rejects.toThrow(/SCT_SELECTION_INVALID/u);
    else {
      const snapshot = await payroll;
      expect(snapshot.rows.filter(row => row.selected).map(row => row.rowId)).toEqual(["0", "2"]);
      expect(snapshot).toMatchObject({ fromDate: "09/13/2026", thruDate: "11/24/2026", emplRecord: "0", pagination: "complete" });
    }
    const target = { phase: "draft", selection: selectionExample } as const;
    await expect(driver.probeSalaryCostTransfer(target)).resolves.toMatchObject({ state: "unknown" });
    await expect(driver.stageSalaryCostTransfer(target)).rejects.toThrow(/SCT_SUBJECT_UNVERIFIED/u);
    await expect(driver.readSalaryCostTransferSubject()).rejects.toThrow(/SCT_SUBJECT_UNVERIFIED/u);
    expect(await page.frameLocator("#main_target_win0").locator("body").getAttribute("data-saved")).toBeNull();
  });
});

it.each([
  ["missing", /payroll grid Next is missing or ambiguous/u],
  ["hidden", /payroll grid Next is hidden/u],
  ["unscoped", /payroll grid Next is missing or ambiguous/u],
  ["late-active", /payroll grid Next does not prove a single page/u],
  ["late-missing", /payroll grid Next is missing or ambiguous/u],
  ["late-duplicate", /payroll grid Next is missing or ambiguous/u],
] as const)("refuses unproven payroll completeness when Next is %s", async (pagination, reason) => {
  await withPayrollPage(async page => {
    await page.evaluate(value => { document.body.dataset.pagination = value; }, pagination);
    const driver = createSctOperations(() => undefined, page, manualClock(new Date(payrollExample.observedAt)));
    await expect(driver.readSalaryCostTransferPayroll(payrollExample.request)).rejects.toThrow(reason);
    const frame = page.frameLocator("#main_target_win0");
    if (pagination.startsWith("late-")) {
      expect(await frame.locator('[id="UC_SCT_PRCS_DTL_SELECTED$2"]').isChecked()).toBe(true);
    }
    expect(await frame.locator("body").getAttribute("data-saved")).toBeNull();
  });
});
