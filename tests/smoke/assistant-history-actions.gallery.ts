import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

for (const [story, enabled, opacity] of [["listed", true, "1"], ["read-only", false, "0.45"]] as const) {
  test(`New chat, Rename and Delete in the ${story} chat history show whether they work`, async ({ mount, page }) => {
    await mount(`assistant/chats/${story}`);
    const shell = page.locator("#hub-shell-assistant");
    const shows = async (action: ReturnType<typeof shell.locator>) => {
      await expect(action).toBeEnabled({ enabled });
      await expect(action).toHaveCSS("opacity", opacity);
      await action.hover();
      await expect(action).toHaveCSS("opacity", opacity);
      if (!enabled) await expect(action).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    };
    await shows(shell.locator('#hub-panel-assistant [aria-label="New chat"]'));
    await shell.locator('[aria-label="History"]').click();
    await shows(shell.locator('.hub-slot-header [aria-label="New chat"]'));
    const row = page.locator(".hub-chat-row").first();
    await row.locator(".hub-chat-open").focus();
    for (const name of [/^Rename chat /u, /^Delete chat /u]) await shows(row.getByRole("button", { name }));
  });
}

test("chat dialogs show the name without a subtitle and keep the deletion warning", async ({ mount, page }) => {
  await mount("assistant/chats/listed");
  await page.getByRole("button", { name: "History", exact: true }).click();
  const row = page.locator(".hub-chat-row").first();
  await row.hover();
  await row.getByRole("button", { name: /^Rename chat /u }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("Rename chat");
  await expect(dialog).toHaveAccessibleDescription("");
  await expect(dialog.getByLabel("Chat title")).toHaveValue("Look up Avery Sample");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await row.hover();
  await row.getByRole("button", { name: /^Delete chat /u }).click();
  await expect(dialog).toHaveAccessibleDescription("“Look up Avery Sample” cannot be restored");
  await expect(dialog.getByText("“Look up Avery Sample” cannot be restored", { exact: true })).toBeVisible();
});

for (const tab of ["Chats", "Activity"]) {
  test(`empty ${tab} is centered under the history toolbar`, async ({ mount, page }) => {
    await mount(`assistant/${tab.toLowerCase()}/empty`);
    await page.getByRole("button", { name: "History", exact: true }).click();
    if (tab === "Activity") await page.getByText(tab, { exact: true }).click();
    const empty = page.locator('.hub-history [data-slot="empty-state"]');
    await expect(empty).toBeVisible();
    const offset = await empty.evaluate(element => {
      const list = element.parentElement?.getBoundingClientRect();
      if (!list) throw new Error("Missing history list");
      const box = element.getBoundingClientRect();
      return Math.abs(box.top + box.bottom - list.top - list.bottom);
    });
    expect(offset).toBeLessThan(2);
  });
}
