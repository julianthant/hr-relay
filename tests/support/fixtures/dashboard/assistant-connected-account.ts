import { PREVIEW_CHATGPT_ACCOUNT, type ChatGptAccountPort, type ChatGptAccountSnapshot } from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";

const connected: ChatGptAccountSnapshot = { state: "connected", name: "Synthetic", email: "synthetic@example.com", planUsage: "enabled" };
export const assistantConnectedAccount: ChatGptAccountPort = {
  ...PREVIEW_CHATGPT_ACCOUNT, mode: "live", getSnapshot: () => connected,
};
