import { chatGptStatusFixture } from "../../../../support/helpers/chatgpt-status-fixture.js";
import type { ChatGptAccountQueries } from "../../../../../src/dashboard/client/queries/chatgpt-account-queries.js";
import { createServedChatGptAccountPort, type ChatGptAuthorizationWindow } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ChatGptAccountStateSchema, ChatGptSignInStartSchema, type ChatGptAccountView } from "../../../../../src/models/dashboard/chatgpt-account.js";

const attemptId = "00000000-0000-4000-8000-000000000001";
const account = ChatGptAccountStateSchema.parse({ state: "connected", name: "Synthetic", email: "synthetic@example.com", expiresAt: "2026-10-12T13:00:00.000Z", planUsage: "enabled" });
const started = ChatGptSignInStartSchema.parse({ state: "started", attemptId, authorizationUrl: "https://auth.openai.com/api/accounts/authorize?state=synthetic", expiresAt: "2026-10-12T12:05:00.000Z" });
function setup(overrides: Partial<ChatGptAccountQueries> = {}, open?: () => ChatGptAuthorizationWindow | undefined) {
  const calls: string[] = [];
  const initialWall = Date.now();
  let persisted: ChatGptAccountView = { state: "signed-out" };
  const complete: ChatGptAccountQueries["completeChatGptSignIn"] = overrides.completeChatGptSignIn ?? (async () => { calls.push("complete"); return { state: "completed", attemptId, account }; });
  const read = overrides.chatGptAccount ?? (async () => { calls.push("read"); return chatGptStatusFixture(persisted); });
  let status = chatGptStatusFixture(persisted);
  const queries: ChatGptAccountQueries = { checkChatGptAccount: async () => { calls.push("check"); return status; },
    startChatGptSignIn: async () => { calls.push("start"); return started; },
    cancelChatGptSignIn: async () => { calls.push("cancel"); return { state: "cancelled", attemptId }; },
    signOutChatGpt: async () => ({ state: "signed-out", remoteRevocation: "confirmed" }), testChatGptOcr: async () => { calls.push("ocr"); return { state: "completed", model: "Synthetic OCR" }; },
    ...overrides,
    chatGptAccount: async () => { status = await read(); return status; },
    completeChatGptSignIn: async (id, signal) => { const result = await complete(id, signal); if (result.state === "completed") persisted = result.account; return result; },
  };
  const popup = { navigate: (url: string) => { calls.push(`navigate:${url}`); }, close: () => { calls.push("close"); } };
  const port = createServedChatGptAccountPort(queries, { nowMs: () => Date.parse("2026-10-12T12:00:00.000Z") + Date.now() - initialWall, open: open ?? (() => { calls.push("open"); return popup; }) });
  return { port, calls };
}

export { account, attemptId, started, setup };
