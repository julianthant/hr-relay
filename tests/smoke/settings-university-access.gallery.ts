import type { Page } from "@playwright/test";
import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

async function show(page: Page, story: string) {
  await page.goto("/");
  await page.evaluate(id => {
    const mount: unknown = Reflect.get(window, "mount");
    if (typeof mount !== "function") throw new Error("Missing gallery mount");
    Reflect.apply(mount, window, [{ story: id }]);
  }, story);
}

for (const viewport of [{ width: 1024, height: 720 }, { width: 1440, height: 900 }]) {
  test(`Settings failures keep controls in place at ${String(viewport.width)} px`, { tag: "@settings" }, async ({ page }) => {
    await page.setViewportSize(viewport);
    const positions = async () => {
      const rows = page.locator(".ds-page-heading, .ds-body-section-heading, .ds-body-row, .ds-switch-row");
      await expect(page.getByText("App", { exact: true })).toBeVisible();
      return rows.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    };
    await show(page, "settings/chatgpt/signed-out");
    await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
    const normal = await positions();
    await show(page, "settings/action/sign-in-unknown");
    await expect(page.getByText("Could not check ChatGPT")).toBeVisible();
    expect(await positions()).toEqual(normal);
    await show(page, "settings/connection/unconfirmed");
    const connection = await positions();
    await page.getByText("API key", { exact: true }).click();
    await expect(page.getByText("Could not confirm the change")).toBeVisible();
    expect(await positions()).toEqual(connection);
    await show(page, "settings/action/timekeeper-name-not-saved");
    const heading = page.getByText("Workflow configuration", { exact: true });
    await expect(heading).toBeVisible();
    const before = await heading.boundingBox();
    await page.getByRole("button", { name: "Edit timekeeper name" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("Sample Person");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Could not confirm the save")).toBeVisible();
    expect(await heading.boundingBox()).toEqual(before);

    await show(page, "settings/action/duo-not-opened");
    const card = page.getByRole("group", { name: "Duo security keys" });
    const duo = card.locator('[data-settings-path="security.duo"]');
    await expect(duo.getByText("Set up", { exact: true })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const layout = async () => Promise.all([duo.boundingBox(), card.boundingBox(), heading.boundingBox()]);
    const quiet = await layout();
    if (!quiet[0] || !quiet[1]) throw new Error("Missing Duo row or card");
    expect(quiet[0].y - quiet[1].y).toBeLessThan(16);
    await duo.getByRole("button", { name: "Set up again" }).click();
    await expect(duo.getByRole("alert")).toHaveText("Could not open Duo setup");
    expect(await layout()).toEqual(quiet);
    await show(page, "settings/action/setup-unknown");
    await expect(duo.getByRole("alert")).toHaveText("Could not confirm setup");
    await expect(duo.getByRole("button", { name: "Retry" })).toBeEnabled();
    await expect(card.getByText("Work security key")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await layout()).toEqual(quiet);
  });

  test(`A held password save and an unconfirmed name change stay apart at ${String(viewport.width)} px`, { tag: "@settings" }, async ({ page }) => {
    await page.setViewportSize(viewport);
    await show(page, "settings/action/password-and-name-unknown");
    const heading = page.locator(".ds-page-heading").first();
    const rows = page.locator(".settings-save-problem");
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(heading).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.getByRole("button", { name: "Edit UCSD password" }).click();
    await page.locator('input[name="ucpathPassword"]').fill("synthetic-input");
    await save.click();
    await expect(rows).toHaveText(["Could not confirm the save"]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const single = await heading.boundingBox();
    await page.getByRole("button", { name: "Edit timekeeper name" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("Sample Person");
    await save.click();
    await expect(rows).toHaveText(["Could not confirm the credential save", "Could not confirm the settings save"]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const apart = async () => {
      const [hold, later] = [await rows.nth(0).boundingBox(), await rows.nth(1).boundingBox()];
      if (!hold || !later) throw new Error("Missing a failed save row");
      expect(later.y - hold.y - hold.height).toBeCloseTo(8, 0);
      return later.y - hold.y;
    };
    const moved = await apart();
    const stacked = await heading.boundingBox();
    if (!single || !stacked) throw new Error("Missing Account heading");
    expect(stacked.y - single.y).toBeCloseTo(moved, 0);
    await page.locator(".settings-content").evaluate(node => { node.scrollTop = node.scrollHeight; });
    await apart();
    await expect(rows.nth(0)).toBeInViewport({ ratio: 1 });
    await expect(rows.nth(1)).toBeInViewport({ ratio: 1 });
  });

  test(`Run check yields to a password failure and returns after Retry at ${String(viewport.width)} px`, { tag: "@settings" }, async ({ page }) => {
    await page.setViewportSize(viewport);
    await show(page, "settings/notice/opened-for-check");
    const instruction = page.getByText("UCSD sign-in: change the highlighted setting", { exact: true });
    const failure = page.getByText("Could not confirm the save", { exact: true });
    const edit = page.getByRole("button", { name: "Edit UCSD username" });
    await expect(instruction).toBeVisible();
    await expect(edit).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const heading = page.locator(".ds-page-heading").first();
    const password = page.locator('[data-settings-path="protected.ucpathPassword"]');
    const row = await password.boundingBox();
    const before = await heading.boundingBox();
    const guidance = await instruction.boundingBox();
    await page.getByRole("button", { name: "Edit UCSD password" }).click();
    await page.locator('input[name="ucpathPassword"]').fill("synthetic-input");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(failure).toBeVisible();
    await expect(instruction).toHaveCount(0);
    const warning = await page.locator(".settings-save-problem").boundingBox();
    if (!warning || !before || !guidance) throw new Error("Missing Account notice or heading");
    expect(warning.y + warning.height).toBeLessThanOrEqual(before.y);
    expect(await heading.boundingBox()).toEqual(before);
    expect(await password.boundingBox()).toEqual(row);
    const counts = () => page.evaluate((): unknown => {
      const read: unknown = Reflect.get(window, "credentialSaveCounts");
      if (typeof read !== "function") throw new Error("Missing credential save counts");
      return Reflect.apply(read, window, []);
    });
    await expect.poll(counts).toEqual({ writes: 1, reads: 2 });
    await expect(edit).toBeDisabled();
    await expect(password.getByRole("button", { name: "Edit UCSD password" })).toBeDisabled();
    await page.evaluate(() => {
      const restore: unknown = Reflect.get(window, "restoreCredentials");
      if (typeof restore !== "function") throw new Error("Missing credential recovery");
      Reflect.apply(restore, window, []);
    });
    await page.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(failure).toHaveCount(0);
    await expect(edit).toBeEnabled();
    await expect(password.getByRole("button", { name: "Edit UCSD password" })).toBeEnabled();
    expect(await counts()).toEqual({ writes: 1, reads: 3 });
    await expect(instruction).toBeVisible();
    expect(await instruction.boundingBox()).toEqual(guidance);
    expect(await heading.boundingBox()).toEqual(before);
    expect(await password.boundingBox()).toEqual(row);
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
