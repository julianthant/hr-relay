import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import type { ChatGptAccountService, ChatGptAccountServiceOptions } from "../../../../src/backend/accounts/chatgpt-account-service.js";
import { chatGptStatusFixture } from "../../helpers/chatgpt-status-fixture.js";

export const ASSISTANT_JOURNEY_IMPORT = import.meta.url;

function catalog(controls: string) {
  const state = readFileSync(join(controls, "assistant-catalog"), "utf8");
  const terra = { slug: "gpt-6.1-terra", displayName: "GPT-6.1 Terra" };
  if (state === "recovered") return { models: [terra] };
  if (state === "initial") return { models: [{ slug: "gpt-6.1-sol", displayName: "GPT-6.1 Sol" }, terra] };
  throw new Error("Assistant catalog unavailable");
}

async function installAccount(controls: string) {
  const account = await import("../../../../src/backend/accounts/chatgpt-account-service.js");
  const status = chatGptStatusFixture({ state: "connected", name: "Synthetic", email: "synthetic@example.com",
    expiresAt: "2099-01-01T00:00:00.000Z", planUsage: "enabled" });
  function createChatGptAccountService(options: ChatGptAccountServiceOptions): ChatGptAccountService {
    return {
      ...account.createChatGptAccountService(options),
      readStatus: () => status,
      checkStatus: async () => status,
      readAssistantModels: () => catalog(controls),
      async prepareAssistantModelPreference(choice, current) {
        current();
        if (!catalog(controls).models.some(model => model.slug === choice.slug)) throw new Error("Unknown Assistant model");
        return current;
      },
    };
  }
  mock.module(new URL("../../../../src/backend/accounts/chatgpt-account-service.ts", import.meta.url),
    { exports: { ...account, createChatGptAccountService } });
}

if (process.argv[4] === "assistant-models" && process.argv[3]) await installAccount(process.argv[3]);
