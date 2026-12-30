import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { storyOf } from "../support/helpers/dashboard/smoke/story-catalogue.js";
import { LONG_NAME } from "../support/helpers/dashboard/smoke/stories/run-dialog-stories.js";
import { CATALOGUE } from "../support/helpers/dashboard/smoke/stories/catalogue.js";

async function open(mount: (id: string) => Promise<unknown>, page: Page, name: string): Promise<void> {
  const id = `run-dialog/reference/${name}`;
  await page.setViewportSize({ width: 1280, height: 900 });
  await mount(id);
  await storyOf(CATALOGUE, id).play?.(page);
}

test("the Input form's sections sit one section gap apart", async ({ mount, page }) => {
  await open(mount, page, "pdfs-none-added");
  const gap = await page.evaluate(() => {
    const pdf = document.querySelector('[role="region"][aria-label="PDF documents"]')?.getBoundingClientRect();
    const refs = document.querySelector('[role="region"][aria-label="References"]')?.getBoundingClientRect();
    if (pdf === undefined || refs === undefined) throw new Error("the form sections are missing");
    const token = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ds-space-body-section-gap"));
    return { between: refs.top - pdf.bottom, token };
  });
  expect(gap.token).toBeGreaterThan(0);
  expect(gap.between).toBeGreaterThanOrEqual(gap.token);
});

test("a one-line picker row is 28px and shows a very long name whole on hover and keyboard focus", async ({ mount, page }) => {
  await open(mount, page, "long-name-menu");
  const row = page.getByRole("menuitem").filter({ hasText: "Roster" }).first();
  expect((await row.boundingBox())?.height).toBe(28);
  const whole = async (): Promise<void> => {
    const tip = page.getByRole("tooltip").filter({ hasText: LONG_NAME });
    await expect(tip).toBeVisible();
    const box = await tip.boundingBox();
    const viewport = page.viewportSize();
    expect(box && viewport && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, "the tooltip sits inside the viewport").toBe(true);
    expect(await tip.evaluate(element => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight), "the whole name fits the tooltip").toBe(true);
  };
  await row.hover();
  await whole();
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toBeHidden();
  await page.getByRole("searchbox", { name: "Find a spreadsheet" }).press("ArrowDown");
  await whole();
});

const SIZES = [{ width: 1280, height: 720 }, { width: 1024, height: 720 }, { width: 640, height: 720 }];

for (const viewport of SIZES) {
  test(`Start run and Rerun open their first section near the stage tabs at ${viewport.width}px`, async ({ mount, page }) => {
    for (const id of ["run-dialog/stage/Input", "run-dialog/stage/Start", "run-dialog/stage/RerunSteps"]) {
      await page.setViewportSize(viewport);
      await mount(id);
      await storyOf(CATALOGUE, id).play?.(page);
      await page.locator(".launch-sections > :first-child").first().waitFor();
      const gap = await page.getByRole("dialog").evaluate(dialog => {
        const tabs = dialog.querySelector('[aria-label="Run configuration path"]');
        const section = dialog.querySelector(".launch-sections > :first-child");
        if (tabs === null || section === null) throw new Error("the form is missing");
        return section.getBoundingClientRect().top - tabs.getBoundingClientRect().bottom;
      });
      expect(gap, id).toBeGreaterThanOrEqual(0);
      expect(gap, id).toBeLessThanOrEqual(24);
    }
  });

  test(`a refused start stays readable beside its button at ${viewport.width}px`, async ({ mount, page }) => {
    const id = "run-dialog/refusal/active-run-exists";
    await page.setViewportSize(viewport);
    await mount(id);
    await storyOf(CATALOGUE, id).play?.(page);
    const footer = page.getByRole("dialog").locator("footer");
    const notice = footer.getByRole("alert");
    await expect(notice).toBeVisible();
    const [frame, line, start] = await Promise.all([footer, notice, footer.getByRole("button", { name: "Start run", exact: true })].map(part => part.boundingBox()));
    if (frame === null || line === null || start === null) throw new Error("the footer has no place on the page");
    expect(line.y).toBeGreaterThanOrEqual(frame.y);
    expect(line.y + line.height).toBeLessThanOrEqual(frame.y + frame.height);
    expect(line.x + line.width).toBeLessThanOrEqual(start.x);
    expect(start.x + start.width).toBeLessThanOrEqual(viewport.width);
    await footer.getByRole("button", { name: "Go to queue" }).focus();
    await expect(footer.getByRole("button", { name: "Go to queue" })).toBeFocused();
  });
}
