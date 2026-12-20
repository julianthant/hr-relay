import type { Page, TestInfo } from "@playwright/test";
import type { DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "live-lifecycle" });

test("a retired login link opens setup or the complete workspace from public state", async ({ dashboard, page, seeded }, testInfo) => {
  const boot = Promise.withResolvers<void>();
  const setup = Promise.withResolvers<void>();
  const url = new URL("/?onboarding=login", seeded.baseUrl);
  url.searchParams.set("day", seeded.day);
  try {
    await page.route("**/api/v1/profile/state", route => route.fulfill({ json: { state: "signed-out" } }));
    await page.route("**/api/v1/profile/sign-up", async route => {
      await setup.promise;
      await route.fulfill({ json: { state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" } });
    });
    await page.goto(url.toString());
    await expect(page.getByRole("heading", { name: "Set up Relay" })).toBeFocused();
    await expect(page.getByRole("link", { name: "Log in" })).toHaveCount(0);
    await expect(page.getByLabel("Work email")).toHaveCount(0);
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByLabel("First name", { exact: false })).toBeFocused();
    for (const name of ["firstName", "lastName", "ucpathUsername", "ucpathPassword"]) await page.locator('input[name="' + name + '"]').fill("fixture");
    await page.locator('input[name="ucpathPassword"]').press("Enter");
    const waiting = page.getByRole("button", { name: "Setting up…" });
    await expect(waiting).toBeDisabled();
    await expect(waiting).toHaveAttribute("aria-busy", "true");
    setup.resolve();
    await expect(page.getByRole("alert")).toHaveText("The profile is unavailable.");
    await expect(page.getByRole("button", { name: "Continue" })).toBeEnabled();
    await page.unroute("**/api/v1/profile/state");
    await page.route("**/api/v1/bootstrap", async route => {
      await boot.promise;
      await route.continue();
    });
    await page.reload();
    const row = `[data-demo-row-id="${dashboard.runId("doneRun")}"]`;
    await expect(page.getByRole("status", { name: "Starting Relay" })).toBeVisible();
    await expect(dashboard.sidebar).toBeHidden();
    await checkStartup(page, dashboard, testInfo, { boot, row });
    await dashboard.settleReads();
  } finally {
    setup.resolve();
    boot.resolve();
    await page.close();
  }
});

async function checkStartup(page: Page, dashboard: DashboardPage, testInfo: TestInfo, { boot, row }: { boot: PromiseWithResolvers<void>; row: string }) {
  const frames = await page.evaluateHandle(queueRow => {
    const frames: { loader: boolean; ready: boolean; skeleton: boolean }[] = [];
    let readyFrames = 0;
    const visible = (selector: string) => [...document.querySelectorAll(selector)].some(node =>
      node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible");
    const record = () => {
      const ready = visible(queueRow);
      if (ready) readyFrames += 1;
      frames.push({ loader: visible("[data-startup-loading]"), ready,
        skeleton: visible('[data-slot="skeleton"], [data-loading-layout]') });
      if (readyFrames < 2) requestAnimationFrame(record);
    };
    record();
    return frames;
  }, row);
  try {
    boot.resolve();
    await expect(dashboard.queue.locator(row)).toBeVisible();
    await expect.poll(() => frames.evaluate(samples => samples.filter(sample => sample.ready).length)).toBeGreaterThanOrEqual(2);
  } finally {
    await testInfo.attach("sign-in startup frames", { body: JSON.stringify(await frames.jsonValue()), contentType: "application/json" });
  }
  const samples = await frames.jsonValue();
  expect(samples[0]).toMatchObject({ loader: true, ready: false });
  const revealed = samples.filter(frame => !frame.loader);
  expect(revealed.length).toBeGreaterThanOrEqual(2);
  expect(revealed.every(frame => frame.ready && !frame.skeleton), "every frame after the loader contains the finished queue").toBe(true);
}
