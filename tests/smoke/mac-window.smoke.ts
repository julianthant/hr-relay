import type { Page } from "@playwright/test";
import type { DashboardPage } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { holdSettingsCode } from "../support/helpers/dashboard/smoke/hold-dashboard-skeleton-read.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Relay/1.0.0 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36";

test.use({ scenario: "live-lifecycle", userAgent: MAC });

const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 1024, height: 720 }];

const control = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function openHidden({ page, dashboard, address }: { page: Page; dashboard: DashboardPage; address: string }) {
  await page.goto(address);
  const collapse = control(page, "Collapse sidebar");
  const expand = control(page, "Expand sidebar");
  await expect(collapse.or(expand)).toBeVisible();
  if (await collapse.isVisible()) await collapse.click();
  await expect(expand).toBeVisible();
  await expect(dashboard.sidebar).toBeHidden();
  return expand;
}

async function top(page: Page, selector: string) {
  return (await page.locator(selector).boundingBox())?.y;
}

function settingsEdges(page: Page) {
  return page.locator(".settings-takeover").evaluate(frame => {
    const content = frame.querySelector(".settings-content");
    if (!content) throw new Error("Missing Settings page");
    const titleRow = frame.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(frame, "::before").left);
    return { titleRow, content: content.getBoundingClientRect().left };
  });
}

async function rowCentres(page: Page) {
  return page.locator(".window-controls button:visible").evaluateAll(buttons => buttons.map(button => {
    const { top: start, height } = button.getBoundingClientRect();
    return start + height / 2;
  }));
}

async function floatSidebar(page: Page, name: string) {
  await page.mouse.move(700, 400);
  await page.mouse.move(2, 400);
  await expect(page.locator(".window-sidebar[data-peek]")).toHaveCount(1);
  await expect(control(page, name)).toBeInViewport({ ratio: 1 });
  return control(page, name);
}

async function expectBellBesideSearch(page: Page) {
  await expect.poll(async () => {
    const bell = await page.locator(".notice-bell").boundingBox();
    const search = await page.locator(".workspace-rail-header").getByRole("button", { name: "Search", exact: true }).boundingBox();
    return bell && search ? [search.x - bell.x, search.y - bell.y, search.width - bell.width] : undefined;
  }).toEqual([36, 0, 0]);
}

async function expectNotificationsInView(page: Page) {
  await page.locator(".window-controls .notice-bell").click();
  await expect(page.locator(".notice-popover")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(page.locator(".notice-popover")).toHaveCount(0);
}

async function expectBellKeepsSidebar(page: Page) {
  await expectBellBesideSearch(page);
  await page.locator(".notice-bell").hover();
  await expect(page.locator(".window-sidebar[data-peek]")).toHaveCount(1);
  await expectBellBesideSearch(page);
}

for (const viewport of VIEWPORTS) {
  test.describe(`Mac window Queue row at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport });

    test("a hidden sidebar leaves a row above the Queue alone, on the line of the window buttons", async ({ dashboard, page, seeded }) => {
      const expand = await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });
      await expect.poll(() => top(page, ".dashboard-queue-column")).toBe(56);
      expect(await top(page, ".dashboard-log-column")).toBe(12);
      expect(await rowCentres(page)).toEqual([34, 34, 34, 34]);
      const forward = await control(page, "Forward").boundingBox();
      const toggle = await expand.boundingBox();
      const bell = await page.locator(".window-controls .notice-bell").boundingBox();
      expect(bell?.x).toBe((toggle?.x ?? 0) + 36);
      const start = await page.locator(".queue-header").getByRole("button", { name: "Start run" }).boundingBox();
      expect(forward?.x).toBe(start?.x);
      for (const button of await page.locator(".window-controls button:visible").all()) await expect(button).toHaveCSS("-webkit-app-region", "no-drag");

      await expectNotificationsInView(page);
      await floatSidebar(page, "Settings");
      await expectBellKeepsSidebar(page);
      expect(await top(page, ".dashboard-queue-column")).toBe(56);
      await page.mouse.move(700, 400);
      await expand.click();
      await expect.poll(() => top(page, ".dashboard-queue-column")).toBe(12);
      expect(await top(page, ".dashboard-log-column")).toBe(12);
      await expectBellBesideSearch(page);
      expect(await rowCentres(page)).toEqual([34, 78, 34, 34]);
      for (const button of await page.locator(".queue-header button").all()) await expect(button).toHaveCSS("-webkit-app-region", "no-drag");
    });

    test("the floating sidebar changes the workflow with the pointer and with the keyboard", async ({ dashboard, page, seeded }) => {
      const expand = await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });
      const title = page.locator(".queue-header-title");
      const first = await title.innerText();
      const rail = page.locator(".workflow-rail button:not(.workflow-rail-start):not([aria-current])");
      await floatSidebar(page, "Settings");
      const second = await rail.first().innerText();
      await rail.first().click();
      await expect(title).toHaveText(second);

      await page.mouse.move(700, 400);
      await expect(dashboard.sidebar).toBeHidden();
      await control(page, "Show sidebar").focus();
      await expect(dashboard.sidebar).toBeVisible();
      const back = page.locator(".workflow-rail button:not(.workflow-rail-start)").filter({ hasText: first }).first();
      await back.press("Enter");
      await expect(title).toHaveText(first);
      await page.keyboard.press("Escape");
      await expect(dashboard.sidebar).toBeHidden();
      await expect(expand).toBeFocused();
    });
  });
}

for (const viewport of VIEWPORTS) {
  test.describe(`Mac window at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport });

    test("what the floating sidebar opened gives the focus back to the visible sidebar button", async ({ dashboard, page, seeded }) => {
      const expand = await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });

      await (await floatSidebar(page, "Settings")).click();
      await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dashboard.queue).toBeVisible();
      await expect(expand).toBeFocused();

      await (await floatSidebar(page, "Search")).click();
      await expect(page.getByRole("combobox", { name: "Search Relay" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(expand).toBeFocused();

      await (await floatSidebar(page, "Sessions console")).click();
      await expect(page.locator("#sessions-console")).toBeFocused();
      await control(page, "Close Sessions").click();
      await expect(expand).toBeFocused();
    });

    test("the window edge opens and closes the sidebar from the keyboard", async ({ dashboard, page, seeded }) => {
      const expand = await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });
      const edge = control(page, "Show sidebar");
      await page.mouse.move(700, 400);
      await edge.focus();
      await page.keyboard.press("Tab");
      await expect(control(page, "Search")).toBeFocused();
      await expect(dashboard.sidebar).toBeVisible();
      await edge.focus();
      await page.keyboard.press("Escape");
      await expect(dashboard.sidebar).toBeHidden();
      await page.keyboard.press("Enter");
      await expect(dashboard.sidebar).toBeVisible();
      await expect(edge).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Tab");
      await expect(dashboard.sidebar.locator(":focus")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(dashboard.sidebar).toBeHidden();
      await expect(expand).toBeFocused();
    });

    test("the skip link stands beside the window buttons", async ({ dashboard, page, seeded }) => {
      await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });
      await page.locator("[data-mac-window]").evaluate(root => { (root as HTMLElement).style.setProperty("--window-lights", "90px"); });
      const skip = page.getByRole("link", { name: "Skip to content" });
      await skip.focus();
      expect((await skip.boundingBox())?.x).toBe(90);
    });
  });
}

for (const { viewport, sidebar } of [{ viewport: VIEWPORTS[0], sidebar: 280 }, { viewport: VIEWPORTS[1], sidebar: 232 }]) {
  test.describe(`Mac window opening Settings at ${String(viewport.width)}x${String(viewport.height)}`, () => {
    test.use({ viewport });

    test("the title row meets the sidebar edge before and after the page code arrives", async ({ dashboard, page, seeded }) => {
      const { script } = await holdSettingsCode(page, seeded.baseUrl);
      await openHidden({ page, dashboard, address: `${seeded.baseUrl}/?day=${seeded.day}` });
      await (await floatSidebar(page, "Settings")).click();
      const code = await script;
      const sections = page.getByRole("navigation", { name: "Settings sections" });
      await expect(page.locator("#dashboard-settings-content")).toBeVisible();
      await expect(sections).toBeHidden();
      expect(await settingsEdges(page)).toEqual({ titleRow: sidebar - 1, content: sidebar });
      await code.continue();
      await expect(sections).toBeVisible();
      expect(await settingsEdges(page)).toEqual({ titleRow: sidebar - 1, content: sidebar });
    });
  });
}
