import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

for (const viewport of [{ width: 1024, height: 720 }, { width: 1440, height: 900 }]) {
  for (const [story, duoLabel] of [
    ["settings/credential-combo/none-saved", "Not set up"],
    ["settings/duo-keys/one-key", "Work security key"],
  ] as const) {
    test(`${story} separates the university access panels at ${String(viewport.width)} px`, { tag: "@settings" }, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto("/");
      await page.evaluate(storyId => {
        const mount: unknown = Reflect.get(window, "mount");
        if (typeof mount !== "function") throw new Error("the gallery page exposes no mount function");
        Reflect.apply(mount, window, [{ story: storyId }]);
      }, story);

      const ucsd = page.getByRole("group", { name: "UCSD sign-in", exact: true });
      const duo = page.getByRole("group", { name: "Duo security keys", exact: true });
      await expect(ucsd).toBeVisible();
      await expect(duo.getByText(duoLabel, { exact: true })).toBeVisible();
      const [ucsdBox, duoBox] = await Promise.all([ucsd.boundingBox(), duo.boundingBox()]);
      if (ucsdBox === null || duoBox === null) throw new Error("the university access panels have no bounds");
      expect(duoBox.y - (ucsdBox.y + ucsdBox.height)).toBeGreaterThanOrEqual(16);
    });
  }
}
