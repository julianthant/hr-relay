import { expect, saveStateFrame, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

const STORY = "run-panel/timeline/hover-card";

test.use({ viewport: { width: 1280, height: 720 } });

test("the running step's card lists its substeps and a step without substeps shows its name and state", async ({ mount, page }) => {
  await mount(STORY);
  const timeline = page.getByRole("navigation", { name: "Run timeline" });
  await timeline.getByRole("button", { name: /^Read timecard · / }).focus();
  const card = page.locator(".log-step-card");
  await expect(card).toBeVisible();
  await expect(card.getByRole("list", { name: "Read timecard substeps" }).getByRole("listitem")).toHaveCount(2);
  await saveStateFrame(page, `${STORY}/running`, 1280);
  await timeline.getByRole("group", { name: /^Finalize document · / }).focus();
  await expect(card).toContainText("Finalize document");
  await expect(card.getByRole("listitem")).toHaveCount(0);
  const [cardBox, panelBox] = [await card.boundingBox(), await timeline.boundingBox()];
  expect(cardBox!.x + cardBox!.width, "the last step's card ends inside the panel").toBeLessThanOrEqual(panelBox!.x + panelBox!.width);
  expect(cardBox!.x).toBeGreaterThanOrEqual(panelBox!.x);
  await saveStateFrame(page, `${STORY}/no-substeps`, 1280);
});

for (const width of [1024, 1440]) {
  test(`Duo shows only elapsed time below the waiting bar at ${width}`, async ({ mount, page }) => {
    await page.setViewportSize({ width, height: 720 });
    await mount("run-panel/logs/needs-duo");
    const stage = page.getByRole("group", { name: "Read request · Duo · 11m 39s", exact: true });
    const title = stage.locator(".log-word > span");
    const elapsed = stage.locator(".log-meta > span");
    await expect(title).toBeInViewport({ ratio: 1 });
    await expect(elapsed).toHaveText("11m 39s");
    await expect(elapsed).toBeInViewport({ ratio: 1 });
    await expect(elapsed).toHaveCSS("white-space", "nowrap");
    expect(await elapsed.evaluate(node => getComputedStyle(node, "::before").content)).toBe("none");
    const bar = stage.locator(".log-word + span");
    await expect(bar).toHaveCSS("background-image", /repeating-linear-gradient/u);
    await expect(page.getByText("Approve the Duo push on your phone to sign in to CRM.", { exact: true })).toBeVisible();
    const bounds = await bar.boundingBox();
    const heading = await title.boundingBox();
    expect(heading!.y + heading!.height).toBeLessThanOrEqual(bounds!.y);
    expect((await elapsed.boundingBox())!.y).toBeGreaterThanOrEqual(bounds!.y + bounds!.height);
    await expect(page.locator('[aria-label="Run logs"] time').first()).toHaveText("09:31:00");
  });
}
