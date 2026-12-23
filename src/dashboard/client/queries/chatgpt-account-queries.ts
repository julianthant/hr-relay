import { AssistantAccessViewSchema, AssistantAccessChangeSchema, type AssistantAccessView, type AssistantKeyChange,
  ChatGptAccountStatusSchema, ChatGptAttemptIdSchema, ChatGptCancelResultSchema, ChatGptConnectionCheckRequestSchema, ChatGptEmptyRequestSchema,
  ChatGptOcrTestResultSchema, ChatGptSignInCompletionSchema, ChatGptSignInRequestSchema, ChatGptSignOutResultSchema, ChatGptSignInStartResultSchema,
  type ChatGptSignInRequest } from "../../../models/dashboard/chatgpt-account.js";
import type { z } from "zod";
import type { DashboardTransport } from "../transport.js";
import { parseOrThrow } from "./query-parse.js";
import { schemaError } from "../errors.js";

export interface ChatGptAccountQueries {
  chatGptAccount(): Promise<z.infer<typeof ChatGptAccountStatusSchema>>;
  setAssistantAccess?(input: z.infer<typeof AssistantAccessChangeSchema>): Promise<AssistantAccessView>;
  changeAssistantKey?(change: AssistantKeyChange): Promise<AssistantAccessView>;
  checkChatGptAccount(signal?: AbortSignal, options?: z.input<typeof ChatGptConnectionCheckRequestSchema>): Promise<z.infer<typeof ChatGptAccountStatusSchema>>;
  startChatGptSignIn(input: ChatGptSignInRequest): Promise<z.infer<typeof ChatGptSignInStartResultSchema>>;
  completeChatGptSignIn(attemptId: string, signal?: AbortSignal): Promise<z.infer<typeof ChatGptSignInCompletionSchema>>;
  cancelChatGptSignIn(attemptId: string, signal?: AbortSignal): Promise<z.infer<typeof ChatGptCancelResultSchema>>;
  signOutChatGpt(signal?: AbortSignal): Promise<z.infer<typeof ChatGptSignOutResultSchema>>;
  testChatGptOcr(signal?: AbortSignal): Promise<z.infer<typeof ChatGptOcrTestResultSchema>>;
}

async function sendKeyChange(transport: DashboardTransport, change: AssistantKeyChange): Promise<AssistantAccessView> {
  const path = "/api/v1/settings/chatgpt-account/assistant-key";
  const view = parseOrThrow(AssistantAccessViewSchema, `POST ${path}`, await transport.requestJson(path, { method: "POST", body: JSON.stringify(change) }));
  const mode = change.action === "remove" ? "subscription" : "api-key";
  if (view.mode !== mode) throw schemaError(`POST ${path}`, "assistant access differs from request");
  return view;
}

export function createChatGptAccountQueries(transport: DashboardTransport): ChatGptAccountQueries {
  return Object.freeze({
    async chatGptAccount() { return parseOrThrow(ChatGptAccountStatusSchema, "GET /api/v1/settings/chatgpt-account", await transport.requestJson("/api/v1/settings/chatgpt-account")); },
    async setAssistantAccess(input: z.infer<typeof AssistantAccessChangeSchema>) {
      const path = "/api/v1/settings/chatgpt-account/assistant-access";
      const view = parseOrThrow(AssistantAccessViewSchema, `POST ${path}`, await transport.requestJson(path,
        { method: "POST", body: JSON.stringify(AssistantAccessChangeSchema.parse(input)) }));
      if (view.mode !== input.mode) throw schemaError(`POST ${path}`, "assistant access differs from request");
      return view;
    },
    changeAssistantKey: (change: AssistantKeyChange) => sendKeyChange(transport, change),
    async checkChatGptAccount(signal?: AbortSignal, options = {}) {
      const path = "/api/v1/settings/chatgpt-account/check";
      return parseOrThrow(ChatGptAccountStatusSchema, `POST ${path}`, await transport.requestJson(path,
        { method: "POST", body: JSON.stringify(ChatGptConnectionCheckRequestSchema.parse(options)), ...(signal === undefined ? {} : { signal }) }));
    },
    async startChatGptSignIn(input: ChatGptSignInRequest) {
      const path = "/api/v1/settings/chatgpt-account/sign-in";
      return parseOrThrow(ChatGptSignInStartResultSchema, `POST ${path}`, await transport.requestJson(path,
        { method: "POST", body: JSON.stringify(ChatGptSignInRequestSchema.parse(input)) }));
    },
    async completeChatGptSignIn(attemptId: string, signal?: AbortSignal) {
      const path = `/api/v1/settings/chatgpt-account/sign-in/${ChatGptAttemptIdSchema.parse(attemptId)}`;
      const result = parseOrThrow(ChatGptSignInCompletionSchema, `GET ${path}`, await transport.requestJson(path, signal === undefined ? undefined : { signal }));
      if (result.attemptId !== attemptId) throw schemaError(`GET ${path}`, "account attempt differs from request");
      return result;
    },
    async cancelChatGptSignIn(attemptId: string, signal?: AbortSignal) {
      const path = `/api/v1/settings/chatgpt-account/sign-in/${ChatGptAttemptIdSchema.parse(attemptId)}/cancel`;
      const result = parseOrThrow(ChatGptCancelResultSchema, `POST ${path}`, await transport.requestJson(path,
        { method: "POST", body: JSON.stringify(ChatGptEmptyRequestSchema.parse({})), ...(signal === undefined ? {} : { signal }) }));
      if (result.state === "cancelled" && result.attemptId !== attemptId) throw schemaError(`POST ${path}`, "account attempt differs from request");
      return result;
    },
    async signOutChatGpt(signal?: AbortSignal) {
      const path = "/api/v1/settings/chatgpt-account/sign-out";
      return parseOrThrow(ChatGptSignOutResultSchema, `POST ${path}`, await transport.requestJson(path,
        { method: "POST", body: JSON.stringify(ChatGptEmptyRequestSchema.parse({})), ...(signal === undefined ? {} : { signal }) }));
    },
    async testChatGptOcr(signal?: AbortSignal) {
      const path = "/api/v1/settings/chatgpt-account/test-ocr";
      return parseOrThrow(ChatGptOcrTestResultSchema, `POST ${path}`, await transport.requestJson(path,
        { method: "POST", body: JSON.stringify(ChatGptEmptyRequestSchema.parse({})), ...(signal === undefined ? {} : { signal }) }));
    },
  });
}
