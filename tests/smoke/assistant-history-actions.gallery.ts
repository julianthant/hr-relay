import { expect, test } from "../support/helpers/dashboard/smoke/gallery-fixtures.js";

for (const [story, enabled, opacity] of [["listed", true, "1"], ["read-only", false, "0.45"]] as const) {
  test(`Rename and Delete in the ${story} chat history show whether they work`, async ({ mount, page }) => {
    await mount(`assistant/chats/${story}`);
    await page.locator('#hub-shell-assistant [aria-label="History"]').click();
    const row = page.locator(".hub-chat-row").first();
    await row.locator(".hub-chat-open").focus();
    for (const name of [/^Rename chat /u, /^Delete chat /u]) {
      const action = row.getByRole("button", { name });
      await expect(action).toBeEnabled({ enabled });
      await expect(action).toHaveCSS("opacity", opacity);
      await action.hover();
      await expect(action).toHaveCSS("opacity", opacity);
      if (!enabled) await expect(action).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
  });
}
