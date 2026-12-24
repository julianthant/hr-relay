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

test("the page icon stays cached when the address changes", async ({ dashboard, page }) => {
  await dashboard.open();
  const icon = await page.locator('link[rel="icon"]').evaluate(link => (link as HTMLLinkElement).href);
  const response = await page.request.get(icon);
  expect(response.headers()["content-type"]).toBe("image/svg+xml");
  expect(response.headers()["cache-control"]).toContain("immutable");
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
