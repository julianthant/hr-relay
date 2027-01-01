import assert from "node:assert/strict";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import {
  createServedChatGptAccountPort, createPreviewChatGptAccountPort, type ChatGptAccountPort, type ChatGptAccountSnapshot,
} from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { chatGptStatusFixture } from "../../helpers/chatgpt-status-fixture.js";

const connected: ChatGptAccountSnapshot = { state: "connected", name: "Synthetic", email: "synthetic@example.com", planUsage: "enabled" };
export const assistantConnectedAccount: ChatGptAccountPort = {
  ...createPreviewChatGptAccountPort(), mode: "live", getSnapshot: () => connected,
};

export async function assistantSavedKeyFixture() {
  const assistantAccess = { mode: "api-key", apiKeyAvailable: true } as const;
  const client = createDashboardClient({ baseUrl: "http://localhost", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/settings/chatgpt-account/assistant-key") {
      assert.equal(init?.method, "POST");
      assert.ok(typeof init?.body === "string");
      assert.deepEqual(JSON.parse(init.body), { action: "save", key: "synthetic-replacement" });
      return Response.json(assistantAccess);
    }
    assert.equal(path, "/api/v1/settings/chatgpt-account");
    return Response.json({ ...chatGptStatusFixture({ state: "signed-out" }), assistantAccess });
  } });
  const account = createServedChatGptAccountPort(client);
  await account.refresh();
  return { account, async replace() {
    assert.ok(account.changeAssistantKey);
    await account.changeAssistantKey({ action: "save", key: "synthetic-replacement" });
  } };
}
