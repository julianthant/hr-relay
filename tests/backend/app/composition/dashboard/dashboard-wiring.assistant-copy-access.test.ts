import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCopyAssistantAccess } from "../../../../../src/backend/accounts/assistant-api-key-account.js";
import type { ChatGptAccountAuthority } from "../../../../../src/backend/accounts/chatgpt-account-service.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerAssistantRoutes } from "../../../../../src/backend/transports/http/routes/assistant.js";
import { registerChatGptAccountRoutes } from "../../../../../src/backend/transports/http/routes/chatgpt-account.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";

const key = "synthetic-copy-assistant-bearer-fixture";
const accessPath = "/api/v1/settings/chatgpt-account/assistant-access";
const model = "gpt-fixture";
const inference = { model, reasoning: { effort: "medium" as const }, input: [{ role: "user" as const, content: "Say hello" }], tools: [] };
let directory: string, keyFile: string;

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-copy-assistant-"));
  keyFile = join(directory, "openai-api-key.env");
  writeFileSync(keyFile, `OPENAI_API_KEY=${key}\n`, { mode: 0o600 });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function subscription() {
  const authority: ChatGptAccountAuthority = { revision: 5, attemptGeneration: 1, availability: "available" };
  const catalog = { models: [{ slug: model, displayName: "Subscription fixture" }] };
  return {
    readAuthority: async () => authority,
    revalidateAuthority: (value: ChatGptAccountAuthority) => value === authority,
    readAssistantModels: () => catalog,
    listAssistantModels: async () => ({ catalog, authority }),
    prepareAssistantModelPreference: async () => () => true as const,
    inferAssistant: vi.fn(async () => ({ responseId: "subscription-reply", model, output: [], usage: { state: "unavailable" as const, reason: "missing" as const } })),
  };
}

function routes(access: ReturnType<typeof createCopyAssistantAccess>, account: ReturnType<typeof subscription>) {
  const app: DashboardApp = new Hono();
  registerChatGptAccountRoutes(app, { clock: systemClock, ...(access === undefined ? {} : { assistantAccess: access }) });
  registerAssistantRoutes(app, { respond: async () => { throw new Error("Unexpected turn ingress in model catalog test"); }, models: access?.models ?? account.readAssistantModels });
  return app;
}

it("defaults to the API key, switches the next inference account, and resets the choice on restart", async () => {
  const account = subscription(), seen: string[] = [];
  const options = { keyFile, fetch: async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    seen.push(path);
    expect(new Headers(init?.headers).get("Authorization") === `Bearer ${key}`).toBe(true);
    return Response.json(path === "/v1/models" ? { data: [{ id: model }] } : {
      id: "key-reply", model, status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] }],
    });
  } };
  const assertCurrent = () => {};
  const access = createCopyAssistantAccess("development", assertCurrent, account, options);
  if (access === undefined) throw new Error("development copy access was refused");
  const app = routes(access, account);
  const choose = (mode: string, expectedMode: string) => app.request(`http://127.0.0.1${accessPath}`, { method: "POST",
    headers: { host: "127.0.0.1", origin: "http://127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ mode, expectedMode }) });
  expect(await (await app.request("/api/v1/settings/chatgpt-account")).json()).toMatchObject({ assistantAccess: { mode: "api-key", apiKeyAvailable: true } });
  expect(await (await app.request("/api/v1/assistant/models")).json()).toEqual({ models: [{ slug: model, displayName: "GPT-fixture" }] });
  expect((await access.account.inferAssistant(inference)).responseId).toBe("key-reply");
  const authority = await access.account.readAuthority();
  const selected = await choose("subscription", "api-key");
  expect(selected.status).toBe(200);
  expect(await selected.json()).toEqual({ mode: "subscription", apiKeyAvailable: true });
  expect(access.account.revalidateAuthority(authority)).toBe(false);
  expect(await (await app.request("/api/v1/assistant/models")).json()).toEqual(account.readAssistantModels());
  expect((await access.account.inferAssistant(inference)).responseId).toBe("subscription-reply");
  expect((await choose("api-key", "api-key")).status).toBe(409);
  expect(createCopyAssistantAccess("development", assertCurrent, account, options)?.read()).toEqual({ mode: "api-key", apiKeyAvailable: true });
  expect((await choose("api-key", "subscription")).status).toBe(200);
  expect((await access.account.inferAssistant(inference)).responseId).toBe("key-reply");
  expect(access.account.revalidateAuthority(authority)).toBe(false);
  expect(account.inferAssistant).toHaveBeenCalledTimes(1);
  expect(seen).toEqual(["/v1/models", "/v1/responses", "/v1/responses"]);
  expect(readdirSync(directory)).toEqual(["openai-api-key.env"]);
});

it("serves only the subscription in production even when a private key file exists", async () => {
  const account = subscription();
  const options = { get keyFile(): string { throw new Error("production tried to construct the API-key account"); } };
  expect(readdirSync(directory)).toContain("openai-api-key.env");
  const access = createCopyAssistantAccess("production", () => {}, account, options);
  expect(access).toBeUndefined();
  const app = routes(access, account);
  expect(await (await app.request("/api/v1/assistant/models")).json()).toEqual(account.readAssistantModels());
  expect(await (await app.request("/api/v1/settings/chatgpt-account")).json()).not.toHaveProperty("assistantAccess");
});

it("shows API-key mode as unavailable on staging when the private key file is missing", async () => {
  rmSync(keyFile);
  const account = subscription(), access = createCopyAssistantAccess("staging", () => {}, account, { keyFile });
  const app = routes(access, account);
  const response = await app.request("/api/v1/settings/chatgpt-account");
  expect(await response.json()).toMatchObject({ assistantAccess: { mode: "subscription", apiKeyAvailable: false } });
  const change = await app.request(`http://127.0.0.1${accessPath}`, { method: "POST",
    headers: { host: "127.0.0.1", origin: "http://127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ mode: "api-key", expectedMode: "subscription" }) });
  expect(change.status).toBe(409);
  expect(access?.read()).toEqual({ mode: "subscription", apiKeyAvailable: false });
});
