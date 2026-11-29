/** The Logs timeline hover card in real Chromium: open on the running step with its substeps, and on a step with none. */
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
