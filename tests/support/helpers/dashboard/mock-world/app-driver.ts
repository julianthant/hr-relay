
import { expect, type Locator, type Page } from "@playwright/test";

export interface AppRoute {
  readonly day: string;
  readonly run?: string;
  readonly section?: string;
  readonly start?: boolean;

  readonly explore?: string;

  readonly catalog?: string;
  readonly archive?: string;
  readonly archiveView?: "runs" | "versions";
  readonly activity?: string;
  readonly settings?: string;
  readonly logPreview?: "selected";
}

export function routeUrl(baseUrl: string, route: AppRoute): string {
  const url = new URL("/", baseUrl);
  url.searchParams.set("day", route.day);
  if (route.run !== undefined) url.searchParams.set("run", route.run);
  if (route.section !== undefined) url.searchParams.set("section", route.section);
  if (route.start === true) url.searchParams.set("start", "1");
  if (route.archive !== undefined) url.searchParams.set("archive", route.archive);
  if (route.archiveView !== undefined) url.searchParams.set("archiveView", route.archiveView);
  if (route.activity !== undefined) url.searchParams.set("activity", route.activity);
  if (route.settings !== undefined) url.searchParams.set("settings", route.settings);
  if (route.explore !== undefined) url.searchParams.set("explore", route.explore);
  if (route.catalog !== undefined) url.searchParams.set("catalog", route.catalog);
  if (route.logPreview !== undefined) url.searchParams.set("logPreview", route.logPreview);
  return url.toString();
}

export async function installFrozenMonotonic(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const scope = window as unknown as { __mockMonotonicFrozen?: true };
    if (scope.__mockMonotonicFrozen === true) return;
    scope.__mockMonotonicFrozen = true;
    const frozen = performance.now();
    Object.defineProperty(performance, "now", {
      configurable: true,
      writable: true,
      value: () => frozen,
    });
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => frame(() => callback(frozen));
  });
}

export async function assertMonotonicFrozen(page: Page): Promise<void> {
  const observed = await page.evaluate(async () => {
    const first = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { first, second: performance.now() };
  });
  if (observed.first !== observed.second) {
    throw new Error(
      `the page's monotonic clock advanced ${String(observed.second - observed.first)}ms during the capture `
      + "(performance.now was not frozen), so every live elapsed on this screen is dated by real browser "
      + "time and no reference holding one can be stable",
    );
  }
}

export async function gotoAppState(page: Page, baseUrl: string, route: AppRoute): Promise<void> {
  await installFrozenMonotonic(page);
  await page.goto(routeUrl(baseUrl, route), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("[data-mock-ready='true']") !== null, undefined, { timeout: 30_000 });
  await expect(page.locator("[data-mock-ready='true']")).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(250);
  await assertMonotonicFrozen(page);
}

export function rowOf(page: Page, runId: string) {
  return page.locator(`[data-demo-row-id='${runId}']`);
}

export async function expectRunningPill(row: Locator, running: number): Promise<void> {
  if (running > 0) await expect(row).toHaveAttribute("aria-description", `${running} running`);
  else await expect(row).not.toHaveAttribute("aria-description");
}
