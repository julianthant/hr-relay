import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const WIDTHS = [1024, 1280, 1440] as const;
const STATES = ["refreshing", "refresh-failed", "refresh-retrying", "evidence-missing", "unconfirmed", "replaying", "all-notices"] as const;
const CONTROLS = ["Back to Emergency Contact batch", "Pause Alex Morgan", "Stop Alex Morgan", "Search logs", "More actions"] as const;

async function controlsAt(page: Page) {
  const boxes: Record<string, unknown> = {};
  for (const name of CONTROLS) boxes[name] = await page.getByRole("button", { name, exact: true }).boundingBox();
  return boxes;
}

for (const width of WIDTHS) {
  test(`the run header keeps its controls in place in every state at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/loaded");
    const still = await controlsAt(page);
    const title = page.getByRole("heading", { name: "Alex Morgan" });
    expect((await title.boundingBox())?.width, "the name keeps a readable width").toBeGreaterThanOrEqual(64);
    const header = page.locator("header", { has: title });
    expect(await header.evaluate(node => node.scrollWidth <= node.clientWidth), "every control is inside the panel").toBe(true);
    for (const state of STATES) {
      await mount(`run-panel/member/${state}`);
      expect(await controlsAt(page), state).toEqual(still);
    }
  });

  test(`every notice reads without hovering at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/member/all-notices");
    for (const words of ["Could not load logs", "Decision details unavailable", "Not confirmed yet."]) {
      const notice = page.getByText(words, { exact: true });
      await expect(notice).toBeInViewport({ ratio: 1 });
      expect(await notice.evaluate(node => node.scrollWidth <= node.clientWidth || getComputedStyle(node).display === "inline"), words).toBe(true);
    }
  });

  test(`the notices above the log lines share one steady row at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    const region = page.getByRole("region", { name: "Run logs", exact: true });
    const top = async (state: string) => {
      await mount(`run-panel/member/${state}`);
      const box = await region.boundingBox();
      expect(box, state).not.toBeNull();
      return box!.y;
    };
    const quiet = await top("loaded");
    const failed = await top("refresh-failed");
    expect(failed - quiet, "one short row").toBeLessThanOrEqual(48);
    const header = page.locator("header", { has: page.getByRole("heading", { name: "Alex Morgan" }) });
    expect((await header.boundingBox())?.height, "the header stays one line").toBeLessThanOrEqual(45);
    const notice = page.getByRole("alert").filter({ hasText: "Could not load logs" });
    const [alone, logs] = [await notice.boundingBox(), await region.boundingBox()];
    expect(Math.abs(alone!.x + alone!.width / 2 - logs!.x - logs!.width / 2), "centered over the log lines").toBeLessThanOrEqual(1);
    await top("all-notices");
    const replay = page.getByRole("button", { name: "Replay exact decision", exact: true });
    await region.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(replay).toBeInViewport({ ratio: 1 });
    const [answer, below] = [await replay.boundingBox(), await notice.boundingBox()];
    expect(below!.y, "two lines, never side by side").toBeGreaterThanOrEqual(answer!.y + answer!.height);
  });

  test(`the log lines hold still while a notice above them is already shown at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    const region = page.getByRole("region", { name: "Run logs", exact: true });
    const line = region.getByRole("heading").first();
    await mount("run-panel/member/refresh-failed");
    const before = [await region.boundingBox(), await line.boundingBox()];
    await mount("run-panel/member/refresh-retrying");
    await expect(page.getByText("Could not load logs", { exact: true })).toBeVisible();
    expect([await region.boundingBox(), await line.boundingBox()], "Relay reads the logs again").toEqual(before);
    await mount("run-panel/member/unconfirmed");
    const row = page.locator("[data-log-notices]");
    const latest = page.getByRole("button", { name: "Jump to latest", exact: true });
    await expect(latest).toBeVisible();
    const [shown, notice] = [await region.boundingBox(), await row.boundingBox()];
    await region.evaluate(node => { node.scrollTop = 200; });
    await expect(latest).toBeVisible();
    expect([await region.boundingBox(), await row.boundingBox()], "the log scrolls").toEqual([shown, notice]);
    await region.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(latest).toBeHidden();
    await expect(page.getByText("Not confirmed yet.", { exact: true })).toBeInViewport({ ratio: 1 });
    expect(await row.boundingBox(), "the notice stays at the end of the log").toEqual(notice);
    expect((await region.boundingBox())!.y, "the log lines start at the same place").toBe(shown!.y);
    await mount("run-panel/member/replaying");
    await expect(page.getByText("Pending", { exact: true })).toBeInViewport({ ratio: 1 });
    expect([await region.boundingBox(), await row.boundingBox()], "a replay is being sent").toEqual([shown, notice]);
  });
}

test("the reason a run cannot start is on screen when its recorded steps open at the end", async ({ mount, page }) => {
  await mount("run-panel/logs/not-starting");
  await page.getByRole("region", { name: "Run logs", exact: true }).evaluate(region => { region.scrollTop = region.scrollHeight; });
  await expect(page.getByText("Add your UCPath sign-in in Settings.")).toBeInViewport({ ratio: 1 });
});
