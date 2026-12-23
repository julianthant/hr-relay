import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

test.use({ viewport: { width: 1280, height: 720 } });

test("a click on an open label reaches the run under it", async ({ mount, page }) => {
  await mount("probe/label/linked-runs");
  await page.getByRole("button", { name: "Linked runs (2)" }).click();
  const rows = page.getByRole("dialog", { name: "Linked runs" }).getByRole("button");
  await rows.first().getByText(/^First/u).hover();
  const label = page.locator(".ds-tooltip");
  await expect(label).toHaveText(/^First/u);
  const [over, under] = [await label.boundingBox(), await rows.nth(1).boundingBox()];
  const top = Math.max(over!.y, under!.y);
  const bottom = Math.min(over!.y + over!.height, under!.y + under!.height);
  expect(bottom - top, "the label covers part of the second run").toBeGreaterThan(4);
  const spot = { x: over!.x + over!.width / 2, y: (top + bottom) / 2 };
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.textContent, spot);
  expect(hit, "the open label takes no pointer").toMatch(/^Second/u);
  await page.mouse.click(spot.x, spot.y);
  await expect(page.getByText("Opened: Second", { exact: true })).toBeVisible();
});
