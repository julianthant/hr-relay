import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

for (const viewport of [{ width: 1024, height: 720 }, { width: 1440, height: 900 }]) {
  test(`Settings failures keep controls in place at ${String(viewport.width)} px`, { tag: "@settings" }, async ({ page }) => {
    await page.setViewportSize(viewport);
    const show = async (story: string) => {
      await page.goto("/");
      await page.evaluate(id => {
        const mount: unknown = Reflect.get(window, "mount");
        if (typeof mount !== "function") throw new Error("Missing gallery mount");
        Reflect.apply(mount, window, [{ story: id }]);
      }, story);
    };
    const positions = async () => {
      const rows = page.locator(".ds-page-heading, .ds-body-section-heading, .ds-body-row, .ds-switch-row");
      await expect(page.getByText("App", { exact: true })).toBeVisible();
      return rows.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    };
    await show("settings/chatgpt/signed-out");
    await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
    const normal = await positions();
    await show("settings/action/sign-in-unknown");
    await expect(page.getByText("Could not check ChatGPT")).toBeVisible();
    expect(await positions()).toEqual(normal);
    await show("settings/connection/unconfirmed");
    const connection = await positions();
    await page.getByText("API key", { exact: true }).click();
    await expect(page.getByText("Could not confirm the change")).toBeVisible();
    expect(await positions()).toEqual(connection);
    await show("settings/action/timekeeper-name-not-saved");
    const heading = page.getByText("Workflow configuration", { exact: true });
    await expect(heading).toBeVisible();
    const before = await heading.boundingBox();
    await page.getByRole("button", { name: "Edit timekeeper name" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("Sample Person");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Could not confirm the save")).toBeVisible();
    expect(await heading.boundingBox()).toEqual(before);
  });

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
