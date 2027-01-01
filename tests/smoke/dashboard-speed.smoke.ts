import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { MOCK_DIST_DIR } from "../support/helpers/dashboard/served-fixtures/bundle.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "live-lifecycle" });

const SCRIPT_BUDGET_BYTES = 2_993_000;
const STYLE_BUDGET_BYTES = 767_000;
const IDLE_STYLE_WRITE_LIMIT = 20;

function assetBytes(extension: string, exclude?: RegExp): number {
  const assets = join(MOCK_DIST_DIR, "assets");
  return readdirSync(assets).filter(name => name.endsWith(extension) && !exclude?.test(name))
    .reduce((total, name) => total + statSync(join(assets, name)).size, 0);
}

test("the dashboard's scripts and styles stay inside their size budgets", () => {
  expect(existsSync(join(MOCK_DIST_DIR, "kit.html")), "the build leaves the specimen page out").toBe(false);
  expect(assetBytes(".js", /worker/u), "script bytes loaded by the dashboard").toBeLessThanOrEqual(SCRIPT_BUDGET_BYTES);
  expect(assetBytes(".css"), "stylesheet bytes loaded by the dashboard").toBeLessThanOrEqual(STYLE_BUDGET_BYTES);
});

test("Queue skips the workbook entry stage and unrelated page downloads", async ({ dashboard, page }) => {
  const scripts: string[] = [];
  page.on("request", request => {
    if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname);
  });
  const dialogs = page.waitForRequest(/\/assets\/run-launch-[\w-]+\.js$/u);
  await dashboard.open();
  await expect(dashboard.queue).toBeVisible();
  await dialogs;
  expect(scripts.filter(path => /\/(?:activity|daily-records|explorer|onboarding|reference-identity)-[\w-]{8}\.js$/u.test(path))).toEqual([]);
});

test("a cold load reaches the queue quickly", async ({ dashboard, page }) => {
  await dashboard.open();
  await expect(dashboard.queue).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const [navigation] = performance.getEntriesByType("navigation");
    return navigation instanceof PerformanceNavigationTiming && navigation.domContentLoadedEventEnd > 0
      ? navigation.domContentLoadedEventEnd : Infinity;
  }), { message: "DOMContentLoaded in ms" }).toBeLessThan(3_000);
  await expect.poll(() => page.evaluate(() => {
    const [paint] = performance.getEntriesByName("first-contentful-paint", "paint");
    return paint?.startTime ?? Infinity;
  }), { message: "first contentful paint in ms" }).toBeLessThan(3_000);
});

test("an address change never asks for the page icon again", async ({ dashboard, page }) => {
  const icons: string[] = [];
  page.on("request", request => { if (request.url().startsWith("http") && request.url().includes("favicon")) icons.push(request.url()); });
  await dashboard.open();
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", /^data:image\/svg\+xml/u);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("combobox", { name: "Search Relay" }).pressSequentially("person");
  await expect(page).toHaveURL(/person/u);
  expect(icons, "requests for the page icon").toEqual([]);
});

test("idle style writes stay within budget", async ({ dashboard, page }) => {
  await dashboard.open();
  await expect(dashboard.queue).toBeVisible();
  const writes = await page.evaluate(async () => {
    let count = 0;
    const observer = new MutationObserver(records => { count += records.length; });
    observer.observe(document.body, { subtree: true, attributeFilter: ["style"] });
    const end = performance.now() + 2_000;
    await new Promise<void>(resolve => {
      const sample = (frameTime: number): void => {
        if (frameTime >= end) resolve();
        else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    observer.disconnect();
    return count;
  });
  expect(writes, "inline style writes in two idle seconds").toBeLessThan(IDLE_STYLE_WRITE_LIMIT);
});
