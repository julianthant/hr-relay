import type { Locator, Page } from "@playwright/test";
import type { DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, SEEDED_PREFERENCE_WRITE, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ actionTimeout: 10_000, scenario: "live-lifecycle" });

test("imports both CSV sizes, opens their saved rows, and picks both as run references", async ({ dashboard, page, failures }) => {
  failures.allow(SEEDED_PREFERENCE_WRITE, "The seeded server does not implement the selected workflow preference.");
  await page.route("**/api/v1/environment", route => route.fulfill({ json: { kind: "installed", profile: "development" } }));
  await dashboard.open();
  await dashboard.openDataPage("Spreadsheets");
  await expect(page.getByText("No spreadsheets yet", { exact: true })).toBeVisible();

  const file = page.locator('input[type="file"][aria-label="Spreadsheet file"]').first();
  const inputs = [
    { name: "Small smoke roster", rows: 3, windowed: false },
    { name: "Large smoke roster", rows: 5_000, windowed: true },
  ];
  for (const { name, rows, windowed } of inputs) await test.step(`Import and open the ${rows}-row CSV`, async () => {
    await importRoster(page, dashboard, file, { name, rows, windowed });
  }, { timeout: 45_000 });

  await page.getByRole("button", { name: /^(Back to dashboard|Close settings)$/u }).click();
  const checks = dashboard.dialog.getByRole("region", { name: "References" });
  for (const { name } of inputs) await test.step(`Pick ${name} as a reference`, async () => {
    await dashboard.openStartDialog();
    await dashboard.dialog.getByRole("navigation", { name: "Workflow" }).getByRole("button", { name: "Person Lookup", exact: true }).click();
    await checks.getByRole("button", { name: "Add spreadsheet" }).click();
    await page.getByRole("searchbox", { name: "Find a spreadsheet" }).fill(name);
    await page.getByRole("menuitem", { name: new RegExp(name, "u") }).click();
    await expect(checks.getByRole("button", { name: `Remove ${name}` })).toBeVisible();
    await expect(checks.getByRole("button", { name: new RegExp(`${name} worksheets, (?!none chosen)`, "u") })).toBeEnabled();
    await dashboard.dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dashboard.dialog).toBeHidden();
  }, { timeout: 20_000 });
});

async function saveRoster(page: Page, name: string) {
  const save = page.getByRole("button", { name: "Add to library" });
  await expect(save).toBeEnabled();
  const release = Promise.withResolvers<void>();
  let received = false;
  await page.route("**/api/v1/workbooks/import", async route => {
    if (route.request().method() !== "POST") { await route.fallback(); return; }
    received = true;
    await release.promise;
    await route.continue();
  });
  try {
    await save.click();
    await expect(save).toBeDisabled();
    await expect.poll(() => received, { message: "The local CSV reached the workbook import route" }).toBe(true);
    await expect(page.getByText(`Added ${name}`, { exact: true })).toBeHidden();
  } finally {
    release.resolve();
  }

  await expect(save).toBeHidden();
  await expect(page.locator('[data-slot="toast-title"]').filter({ hasText: `Added ${name}` })).toBeVisible();
}

async function importRoster(page: Page, dashboard: DashboardPage, file: Locator, { name, rows, windowed }: { name: string; rows: number; windowed: boolean }) {
  const firstEid = 10_000_001;
  const lastEid = String(firstEid + rows - 1);
  const csv = ["Employee ID", ...Array.from({ length: rows }, (_, index) => String(firstEid + index))].join("\n");
  await page.getByRole("button", { name: "Import", exact: true }).first().click();
  await expect(page.getByRole("menuitem", { name: /From this computer/u })).toBeVisible();
  await page.keyboard.press("Escape");
  await file.setInputFiles({ name: `${name}.csv`, mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(name);
  await expect(page.getByText("Not in the library yet", { exact: true })).toBeVisible();
  await expect(page.getByRole("listitem", { name, exact: true })).toHaveCount(0);

  await saveRoster(page, name);
  const entry = page.getByRole("listitem", { name, exact: true });
  await expect(entry).toHaveCount(1);
  await entry.click();
  await expect(dashboard.pageHeading(name)).toBeVisible();
  if (windowed) {
    const table = page.getByRole("region", { name: "Preview", exact: true }).getByRole("table");
    await expect(table).toHaveAttribute("aria-rowcount", String(rows + 1));
    await expect(table.getByRole("cell", { name: String(firstEid), exact: true })).toBeVisible();
    expect(await table.locator("tr").count()).toBeLessThan(100);
  } else {
    await expect(page.getByRole("row")).toHaveCount(rows + 1);
  }
  await page.getByRole("searchbox", { name: "Search this sheet" }).fill(lastEid);
  await expect(page.getByRole("cell", { name: lastEid, exact: true })).toBeVisible();
  await expect(page.getByRole("row")).toHaveCount(2);
  await page.getByRole("button", { name: "Spreadsheets", exact: true }).click();
  await expect(dashboard.pageHeading("Spreadsheets")).toBeVisible();
}
