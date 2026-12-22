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
