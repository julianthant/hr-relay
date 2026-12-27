import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

for (const width of [1024, 1440]) {
  test(`Queue options keeps the Group by focus ring clear of its submenu after Escape at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.goto("/");
    await page.evaluate(() => {
      const mount: unknown = Reflect.get(window, "mount");
      if (typeof mount !== "function") throw new Error("Missing gallery mount");
      Reflect.apply(mount, window, [{ story: "shell/header/decisions" }]);
    });
    await page.getByRole("button", { name: /^Options/ }).click();
    const status = page.getByRole("menuitem", { name: /^Status/ });
    await status.hover();
    const filters = page.getByRole("menu", { name: "Filter by status" });
    await expect(filters).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(filters).toHaveCount(0);
    await expect(status).toBeFocused();

    const group = page.getByRole("menuitem", { name: /^Group by/ });
    await group.hover();
    const choices = page.getByRole("menu", { name: "Group by" });
    await expect(choices).toBeVisible();
    await expect(group).toBeFocused();
    await expect(group).toHaveCSS("outline-style", "solid");
    await expect(group).toHaveCSS("outline-width", "2px");
    const ring = await group.evaluate(row => {
      const style = getComputedStyle(row);
      const extent = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      const box = row.getBoundingClientRect();
      return { left: box.left - extent, right: box.right + extent };
    });
    const submenu = await choices.evaluate(menu => {
      const { left, right } = menu.getBoundingClientRect();
      return { left, right };
    });
    expect(submenu.left >= ring.right || submenu.right <= ring.left).toBe(true);
  });
}
