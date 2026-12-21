import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { Page } from "playwright";
import { it, expect } from "vitest";
import { createSctOperations, unavailableSctOperations } from "../../../../../src/backend/systems/ucpath/driver/salary-cost-transfer-operation.js";
import { sctPage } from "../../../../../src/backend/systems/ucpath/driver/salary-cost-transfer-page.js";
import { readSctPayroll } from "../../../../../src/backend/systems/ucpath/driver/salary-cost-transfer-payroll.js";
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

function readSyntheticPayroll(page: Page) {
  return readSctPayroll(sctPage(() => undefined, page), payrollExample.request, manualClock(new Date(payrollExample.observedAt)), "data-synthetic-payroll-member");
}

it.each([false, true])("checks exact Classic payroll selection before Save when the grid changes = %s", async changed => {
  await withPayrollPage(async page => {
    if (changed) await page.evaluate(() => { document.body.dataset.changed = "true"; });
    const driver = createSctOperations(() => undefined, page, manualClock(new Date(payrollExample.observedAt)));
    expect(driver.commitSalaryCostTransfer).toBe(unavailableSctOperations.commitSalaryCostTransfer);
    expect(driver.commitSalaryCostTransfer).toBe(driver.stageSalaryCostTransfer);
    const payroll = readSyntheticPayroll(page);
    if (changed) await expect(payroll).rejects.toThrow(/SCT_SELECTION_INVALID/u);
    else {
      const snapshot = await payroll;
      expect(snapshot.rows.filter(row => row.selected).map(row => row.rowId)).toEqual(["member-earned", "member-retro"]);
      expect(snapshot).toMatchObject({ fromDate: "09/13/2026", thruDate: "11/24/2026", emplRecord: "0", pagination: "complete" });
      const frame = page.frameLocator("#main_target_win0");
      expect(await frame.locator("input[type=checkbox]:checked").evaluateAll(inputs => inputs.map(input => input.id))).toEqual([
        "UC_SCT_PRCS_DTL_SELECTED$0", "UC_SCT_PRCS_DTL_SELECTED$2",
      ]);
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
    await expect(readSyntheticPayroll(page)).rejects.toThrow(reason);
    const frame = page.frameLocator("#main_target_win0");
    if (pagination.startsWith("late-")) {
      expect(await frame.locator('[id="UC_SCT_PRCS_DTL_SELECTED$2"]').isChecked()).toBe(true);
    }
    expect(await frame.locator("body").getAttribute("data-saved")).toBeNull();
  });
});

it("tracks the same payroll members through reordering and renumbering after clear and click", async () => {
  await withPayrollPage(async page => {
    await page.evaluate(() => { document.body.dataset.membership = "reorder"; });
    const snapshot = await readSyntheticPayroll(page);
    expect(snapshot.rows.map(row => [row.rowId, row.selected])).toEqual([
      ["member-disabled", false], ["member-earned", true], ["member-protected", false], ["member-retro", true],
    ]);
    const frame = page.frameLocator("#main_target_win0");
    expect(await frame.locator('[id="UC_SCT_PRCS_DTL_SELECTED$0"]').getAttribute("data-synthetic-payroll-member")).toBe("member-retro");
    expect(await frame.locator("body").getAttribute("data-clicked")).toBe("member-earned,member-retro");
  });
});

it("holds payroll selection before clear or clicks when an eligible row is hidden", async () => {
  await withPayrollPage(async page => {
    await page.evaluate(() => { document.body.dataset.membership = "hidden-eligible-row"; });
    await expect(readSyntheticPayroll(page)).rejects.toThrow(/SCT_SELECTION_INVALID: payroll member control or cell is hidden/u);
    const frame = page.frameLocator("#main_target_win0");
    expect(await frame.locator('[id="UC_SCT_PRCS_DTL_SELECTED$1"]').isChecked()).toBe(true);
    const body = frame.locator("body");
    expect(await body.getAttribute("data-cleared")).toBeNull();
    expect(await body.getAttribute("data-clicked")).toBeNull();
    expect(await body.getAttribute("data-paged")).toBeNull();
    expect(await body.getAttribute("data-saved")).toBeNull();
  });
});

it.each([
  ["final-page", /Previous does not prove a single page/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["previous-missing", /Previous is missing or ambiguous/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["previous-hidden", /Previous is hidden/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["previous-unscoped", /Previous is missing or ambiguous/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["previous-duplicate", /Previous is missing or ambiguous/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["previous-malformed", /Previous does not prove a single page/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["pager-mismatch", /paging controls do not match/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["next-malformed", /Next does not prove a single page/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["next-actionable", /Next does not prove a single page/u, { cleared: null, clicked: null, checkedSlots: [1] }],
  ["after-clear-previous", /Previous does not prove a single page/u, { cleared: "true", clicked: null, checkedSlots: [] }],
  ["after-click-previous", /Previous does not prove a single page/u, { cleared: "true", clicked: "member-earned", checkedSlots: [0] }],
] as const)("holds payroll selection when the grid paging evidence is %s", async (pagination, reason, { cleared, clicked, checkedSlots }) => {
  await withPayrollPage(async page => {
    await page.evaluate(value => { document.body.dataset.pagination = value; }, pagination);
    await expect(readSyntheticPayroll(page)).rejects.toThrow(reason);
    const frame = page.frameLocator("#main_target_win0");
    const body = frame.locator("body");
    expect(await body.getAttribute("data-cleared")).toBe(cleared);
    expect(await body.getAttribute("data-clicked")).toBe(clicked);
    expect(await body.getAttribute("data-paged")).toBeNull();
    expect(await body.getAttribute("data-saved")).toBeNull();
    expect(await frame.locator("input[type=checkbox]:checked").evaluateAll(inputs => inputs.map(input => input.id))).toEqual(
      checkedSlots.map(slot => `UC_SCT_PRCS_DTL_SELECTED$${slot}`),
    );
  });
});

it.each([
  ["missing-key", /payroll member key/u, null, null],
  ["duplicate-key", /payroll member key/u, null, null],
  ["suffix-key", /payroll member key/u, null, null],
  ["ambiguous-slot", /do not join uniquely/u, null, null],
  ["replace-after-clear", /payroll membership changed after Deselect All/u, "true", null],
  ["replace-protected", /payroll membership changed after Deselect All/u, "true", null],
  ["drop-after-clear", /payroll membership changed after Deselect All/u, "true", null],
  ["replace-after-click", /payroll membership or selection changed/u, "true", "member-earned"],
  ["select-other", /payroll membership or selection changed/u, "true", "member-earned"],
  ["select-protected", /payroll membership or selection changed/u, "true", "member-earned"],
] as const)("holds payroll selection for %s", async (membership, reason, cleared, clicked) => {
  await withPayrollPage(async page => {
    await page.evaluate(value => { document.body.dataset.membership = value; }, membership);
    await expect(readSyntheticPayroll(page)).rejects.toThrow(reason);
    const body = page.frameLocator("#main_target_win0").locator("body");
    expect(await body.getAttribute("data-cleared")).toBe(cleared);
    expect(await body.getAttribute("data-clicked")).toBe(clicked);
    expect(await body.getAttribute("data-saved")).toBeNull();
  });
});

it.each(["crossed-position", "crossed-date"])("holds payroll selection before clear or clicks for %s IDs", async membership => {
  await withPayrollPage(async page => {
    await page.evaluate(value => { document.body.dataset.membership = value; }, membership);
    await expect(readSyntheticPayroll(page)).rejects.toThrow(/SCT_SELECTION_INVALID: payroll controls and cells do not share one physical row/u);
    const frame = page.frameLocator("#main_target_win0");
    expect(await frame.locator("input[type=checkbox]:checked").evaluateAll(inputs => inputs.map(input => input.id))).toEqual([
      "UC_SCT_PRCS_DTL_SELECTED$1",
    ]);
    const body = frame.locator("body");
    expect(await body.getAttribute("data-cleared")).toBeNull();
    expect(await body.getAttribute("data-clicked")).toBeNull();
    expect(await body.getAttribute("data-saved")).toBeNull();
  });
});

it.each(["default", "no-default"])("holds the real driver before selection with %s payroll selections", async membership => {
  await withPayrollPage(async page => {
    await page.evaluate(value => { document.body.dataset.membership = value; }, membership);
    const driver = createSctOperations(() => undefined, page, manualClock(new Date(payrollExample.observedAt)));
    await expect(driver.readSalaryCostTransferPayroll(payrollExample.request)).rejects.toThrow(/payroll member identity is unverified/u);
    const frame = page.frameLocator("#main_target_win0");
    expect(await frame.locator('[id="UC_SCT_PRCS_DTL_SELECTED$1"]').isChecked()).toBe(membership === "default");
    expect(await frame.locator("body").getAttribute("data-cleared")).toBeNull();
    expect(await frame.locator("body").getAttribute("data-clicked")).toBeNull();
    expect(await frame.locator("body").getAttribute("data-saved")).toBeNull();
  });
});
