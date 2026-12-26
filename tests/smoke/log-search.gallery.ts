import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import type { Page } from "@playwright/test";

for (const viewport of DESKTOP_VIEWPORTS) {
  test(`opening Logs shows the pending decision without focusing its actions at ${viewport.width}`, async ({ mount, page }) => {
    await page.setViewportSize(viewport);
    await mount("run-panel/decision/review-before-write");
    const form = page.getByRole("form", { name: "Review before writing" });
    await expect(form).toBeInViewport({ ratio: 1 });
    await expect(form.getByRole("button", { name: "Confirm" })).toBeEnabled();
    await expect(form.locator(":focus")).toHaveCount(0);
    const logs = page.getByRole("region", { name: "Run logs", exact: true });
    await logs.press("Home");
    await expect.poll(() => logs.evaluate(node => node.scrollTop)).toBe(0);
    await expect(form).not.toBeInViewport();
    await page.getByRole("button", { name: "Jump to latest" }).click();
    await expect(form).toBeInViewport({ ratio: 1 });
  });
}

const writeFailures = [
  ["not-attempted", "Read separation document", "The document did not finish loading.", "No write attempted", "Retry step"],
  ["prepared", "File termination", "The date field could not be filled.", "Not submitted", "Correct date"],
  ["attempting", "File termination", "UCPath disconnected before returning a result.", "Result unknown · do not submit again", null],
  ["committed", "Verify termination", "The transaction page could not be opened.", "Submitted · do not submit again", "Mark as failed"],
  ["verified", "Finalize Kuali document", "The comments field could not be found.", "UCPath termination already verified", "Mark as failed"],
  ["unknown", "Verify termination", "No reliable submission result is available.", "Result unknown · do not submit again", null],
] as const;

for (const viewport of [...DESKTOP_VIEWPORTS, { width: 1440, height: 900 }]) {
  for (const [state, title, reason, submission, action] of writeFailures) {
    test(`opening Logs shows the ${state} write explanation at ${viewport.width}`, async ({ mount, page }) => {
      await page.setViewportSize(viewport);
      await mount(`run-panel/write/${state}`);
      const card = page.getByRole("form", { name: title, exact: true });
      await expect(card.getByRole("heading", { name: title })).toBeInViewport({ ratio: 1 });
      await expect(card.getByText(`${reason} ${submission}`, { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(card).not.toBeFocused();
      await expect(card.locator(":focus")).toHaveCount(0);
      await expect(card.getByRole("button", { name: "Cancel run" })).toBeVisible();
      if (action) await expect(card.getByRole("button", { name: action, exact: true })).toBeVisible();
      else await expect(card.getByRole("button", { name: "Confirm" })).toHaveCount(0);
      await expect(card.getByRole("button", { name: "Retry step" })).toHaveCount(state === "not-attempted" ? 1 : 0);
      await expect(page.locator('[data-decision-state="failed"]').getByRole("button", { name: /Enlarge screenshot captured at/ })).toHaveCount(3);
    });
  }
}

const painted = (page: Page) => page.evaluate(() => {
  const current = [...(CSS.highlights.get("log-match-current") ?? [])] as Range[];
  const box = current[0]?.getBoundingClientRect();
  const view = document.querySelector('[role="region"][aria-label="Run logs"]')?.getBoundingClientRect();
  return {
    current: current.length,
    total: current.length + (CSS.highlights.get("log-match")?.size ?? 0),
    inView: box !== undefined && view !== undefined && box.top >= view.top && box.bottom <= view.bottom,
  };
});

for (const [query, presses] of [["employ", 8], ["09/01", 1], ["UCPath", 6]] as const) {
  test(`log search for "${query}" counts, paints and shows each match`, async ({ mount, page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await mount("run-panel/log-header/default");
    await page.getByRole("button", { name: "Search logs" }).click();
    const input = page.getByRole("searchbox", { name: "Search logs" });
    await input.fill(query);
    const status = page.getByRole("search").getByRole("status");
    await expect(status).toHaveText(/^1 of \d+$/u);
    const total = Number((await status.textContent())?.split(" of ")[1]);
    for (let press = 0; press <= presses; press += 1) {
      await expect(status).toHaveText(`${String((press % total) + 1)} of ${String(total)}`);
      await expect.poll(() => painted(page)).toEqual({ current: 1, total, inView: true });
      await input.press("Enter");
    }
  });
}

for (const width of [1024, 1280, 1600]) {
  test(`search on a running dry-run child run keeps every header control inside the panel at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/log-header/search-child");
    await page.getByRole("button", { name: "Search logs" }).click();
    const input = page.getByRole("searchbox", { name: "Search logs" });
    await input.fill("employment");
    await expect(page.getByRole("search").getByRole("status")).toHaveText("1 of 2");
    expect(await input.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const panel = page.getByRole("region", { name: "Selected run logs" });
    const edge = await panel.boundingBox();
    expect((await panel.locator("header").first().boundingBox())!.height).toBeLessThanOrEqual(45);
    for (const control of [panel.getByRole("button", { name: "Close search" }), panel.getByRole("button", { name: "More actions" })]) {
      const box = await control.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(edge!.x + edge!.width);
    }
    expect((await panel.getByRole("heading", { level: 2 }).boundingBox())!.width).toBeGreaterThanOrEqual(96);
  });
}

for (const width of [1280, 1600]) {
  test(`with search closed the run title is not truncated at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/log-header/search-child");
    const title = page.getByRole("region", { name: "Selected run logs" }).getByRole("heading", { level: 2 });
    await expect(title).toBeVisible();
    expect(await title.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  });
}

test("with search open at 1024 Tab runs from Back to More actions in drawn order", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount("run-panel/log-header/search-child");
  await page.getByRole("button", { name: "Search logs" }).click();
  const panel = page.getByRole("region", { name: "Selected run logs" });
  await panel.getByRole("button", { name: "Back to Emergency Contact batch" }).focus();
  const stops: { name: string; cy: number; x: number }[] = [];
  for (let step = 0; step < 14; step++) {
    const stop = await page.evaluate(() => {
      const node = document.activeElement as HTMLElement;
      const box = node.getBoundingClientRect();
      return { name: node.getAttribute("aria-label") ?? node.textContent ?? "", cy: box.top + box.height / 2, x: box.left };
    });
    stops.push(stop);
    if (stop.name === "More actions") break;
    await page.keyboard.press("Tab");
  }
  expect(stops[0].name).toBe("Back to Emergency Contact batch");
  expect(stops.at(-1)!.name).toBe("More actions");
  expect(stops.some(stop => stop.name === "Search logs")).toBe(true);
  const drawn = [...stops].sort((a, b) => (Math.abs(a.cy - b.cy) > 10 ? a.cy - b.cy : a.x - b.x));
  expect(stops.map(stop => stop.name)).toEqual(drawn.map(stop => stop.name));
});

test("at 1024 the search field shows a typed query in full beside its match count", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await mount("run-panel/log-header/search-child");
  await page.getByRole("button", { name: "Search logs" }).click();
  const input = page.getByRole("searchbox", { name: "Search logs" });
  await input.fill("employment");
  await expect(page.getByText(/\d+ of \d+/)).toBeVisible();
  expect(await input.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("a focused header button keeps focus while the header re-measures", async ({ mount, page }) => {
  await page.setViewportSize({ width: 1600, height: 720 });
  await mount("run-panel/log-header/search-child");
  const back = page.getByRole("button", { name: "Back to Emergency Contact batch" });
  await back.focus();
  for (const width of [1280, 1100, 900, 1280, 1600]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(back).toBeFocused();
  }
});

test("the run menu closes on Escape and returns focus to its button", async ({ mount, page }) => {
  await mount("run-panel/log-header/default");
  const more = page.getByRole("button", { name: "More actions" });
  await more.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(more).toBeFocused();
});

test("Tab after a timeline jump visits the next and last screenshots", async ({ mount, page }) => {
  await mount("run-panel/member/long-run");
  await page.getByRole("button", { name: /Middle/ }).click();
  const line = page.getByRole("heading", { name: "Read record 120" });
  await expect(line).toBeFocused();
  const before = await line.boundingBox();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Enlarge screenshot captured at 09:02:01" })).toBeFocused();
  expect(await line.boundingBox()).toEqual(before);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Enlarge screenshot captured at 09:04:01" })).toBeFocused();
});
