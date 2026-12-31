import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCopyAssistantAccess } from "../../../../../src/backend/accounts/assistant-api-key-account.js";
import type { ChatGptAccountAuthority } from "../../../../../src/backend/accounts/chatgpt-account-service.js";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerChatGptAccountRoutes } from "../../../../../src/backend/transports/http/routes/chatgpt-account.js";
import { registerDebugResponses } from "../../../../../src/backend/transports/http/routes/debug-responses.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { debugTimelineFixture } from "../../../../support/helpers/backend/debug-timeline-fixture.js";

const first = "synthetic-first-operator-key", second = "synthetic-second-operator-key";
const model = "gpt-fixture";
const inference = { model, reasoning: { effort: "medium" as const }, input: [{ role: "user" as const, content: "Say hello" }], tools: [] };
const NO_KEY = { mode: "subscription", apiKeyAvailable: false }, USING_KEY = { mode: "api-key", apiKeyAvailable: true };
const FILE_REFUSED = { apiKeyAvailable: false, apiKeyProblem: "CHATGPT_KEY_FILE_REFUSED" };
let directory: string, keyFile: string;

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-assistant-key-change-"));
  keyFile = join(directory, "openai-api-key.env");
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
    inferAssistant: async () => ({ responseId: "subscription-reply", model, output: [], usage: { state: "unavailable" as const, reason: "missing" as const } }),
  };
}

function provider(models: () => Response | Promise<Response> = () => Response.json({ data: [{ id: model }] })) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(url instanceof Request ? url.url : url).pathname === "/v1/models") return models();
    const reply = new Headers(init?.headers).get("Authorization") === `Bearer ${first}` ? "first-key-reply" : "second-key-reply";
    return Response.json({ id: reply, model, status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] }] });
  });
}

function dashboard(fetchApi = provider()) {
  const access = createCopyAssistantAccess("development", () => {}, subscription(), { keyFile, fetch: fetchApi });
  if (access === undefined) throw new Error("development copy access was refused");
  const app: DashboardApp = new Hono(), { records, repository } = debugTimelineFixture();
  registerDebugResponses(app, createDebugEventWriter({ repository, clock: systemClock, build: "test" }));
  registerChatGptAccountRoutes(app, { clock: systemClock, assistantAccess: access });
  const change = (body: unknown, origin = "http://127.0.0.1") => app.request("http://127.0.0.1/api/v1/settings/chatgpt-account/assistant-key", { method: "POST",
    headers: { host: "127.0.0.1", origin, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const save = (key: string) => change({ action: "save", key });
  const remove = () => change({ action: "remove" });
  const status = async () => (await app.request("/api/v1/settings/chatgpt-account")).text();
  return { access, change, save, remove, status, records };
}

it("saves, replaces and removes a key without a restart and never serves it", async () => {
  const { access, save, remove, status } = dashboard();
  expect(access.read()).toEqual(NO_KEY);
  const saved = await save(` ${first}\n`);
  expect(saved.status).toBe(200);
  expect(saved.headers.get("cache-control")).toBe("no-store");
  expect(await saved.json()).toEqual(USING_KEY);
  expect((await access.account.inferAssistant(inference)).responseId).toBe("first-key-reply");
  expect(await (await save(second)).json()).toEqual(USING_KEY);
  expect((await access.account.inferAssistant(inference)).responseId).toBe("second-key-reply");
  const served = await status();
  expect(served).not.toContain(second);
  expect(JSON.parse(served)).toMatchObject({ assistantAccess: USING_KEY });
  expect(await (await remove()).json()).toEqual(NO_KEY);
  expect((await access.account.inferAssistant(inference)).responseId).toBe("subscription-reply");
  expect(existsSync(keyFile)).toBe(false);
});

it.each([
  ["save", { action: "save", key: second }, "second-key-reply"],
  ["removal", { action: "remove" }, "subscription-reply"],
])("lets a running turn finish on its first key after a %s", async (_name, body, next) => {
  const { access, save, change } = dashboard();
  await save(first);
  const { authority } = await access.account.listAssistantModels();
  expect((await change(body)).status).toBe(200);
  expect(access.account.revalidateAuthority(authority)).toBe(true);
  expect((await access.account.inferAssistant(inference, undefined, undefined, authority)).responseId).toBe("first-key-reply");
  const { authority: nextAuthority } = await access.account.listAssistantModels();
  expect((await access.account.inferAssistant(inference, undefined, undefined, nextAuthority)).responseId).toBe(next);
});

it("lets a running subscription turn finish when a key is saved", async () => {
  const { access, save } = dashboard();
  const { authority } = await access.account.listAssistantModels();
  expect((await save(first)).status).toBe(200);
  expect(access.account.revalidateAuthority(authority)).toBe(true);
  expect((await access.account.inferAssistant(inference, undefined, undefined, authority)).responseId).toBe("subscription-reply");
});

it.each([
  ["a refused key", () => new Response("not json", { status: 401 }), 422, "CHATGPT_KEY_REFUSED"],
  ["a forbidden key", () => Response.json({ error: { code: "forbidden" } }, { status: 403 }), 422, "CHATGPT_KEY_REFUSED"],
  ["a lost connection", () => Promise.reject(new TypeError(`fetch failed for ${second}`)), 503, "CHATGPT_KEY_UNCHECKED"],
  ["a provider outage", () => Response.json({}, { status: 500 }), 503, "CHATGPT_KEY_UNCHECKED"],
  ["a rate limit", () => Response.json({}, { status: 429 }), 503, "CHATGPT_KEY_UNCHECKED"],
])("keeps the earlier key after %s", async (_name, models, expectedStatus, code) => {
  writeFileSync(keyFile, `OPENAI_API_KEY=${first}\n`, { mode: 0o600 });
  const { access, save } = dashboard(provider(models));
  const refused = await save(second), body = await refused.text();
  expect(refused.status).toBe(expectedStatus);
  expect(JSON.parse(body)).toMatchObject({ code });
  expect(body).not.toContain(second);
  expect(readFileSync(keyFile, "utf8")).toBe(`OPENAI_API_KEY=${first}\n`);
  expect(access.read()).toEqual(USING_KEY);
});

it.each([
  ["a malformed key", { action: "save", key: "has a space inside it" }],
  ["plain words", { action: "save", key: "please call me tomorrow" }],
  ["a key broken over two lines", { action: "save", key: `${second.slice(0, 9)}\n${second.slice(9)}` }],
  ["an empty key", { action: "save", key: " " }],
  ["an unknown field", { action: "save", key: second, note: "x" }],
])("refuses %s without asking the provider", async (_name, body) => {
  const fetchApi = provider(), { change } = dashboard(fetchApi);
  const refused = await change(body);
  expect(refused.status).toBe(422);
  expect(await refused.text()).not.toContain(second);
  expect(fetchApi).not.toHaveBeenCalled();
  expect(existsSync(keyFile)).toBe(false);
});

it.each([
  ["a broken", `{"action":"save","key":"${second}`],
  ["an oversized", JSON.stringify({ action: "save", key: second.padEnd(8192, "x") })],
])("refuses %s request body without repeating it", async (_name, body) => {
  const fetchApi = provider(), { change } = dashboard(fetchApi);
  const refused = await change(body);
  expect(refused.status).toBe(400);
  expect(await refused.text()).not.toContain(second);
  expect(fetchApi).not.toHaveBeenCalled();
});

it.each([
  ["a key the provider refused", { action: "save", key: second }, "CHATGPT_KEY_REFUSED"],
  ["a body that is not JSON", `{"action":"save","key":"${second}`, "CHATGPT_KEY_REFUSED"],
])("keeps the key out of the event log after %s", async (_name, body, code) => {
  const { change, records } = dashboard(provider(() => Response.json({ error: { message: second } }, { status: 401 })));
  expect((await change(body)).ok).toBe(false);
  expect(records.map(record => record.payload)).toMatchObject([{ kind: "debug", event: { category: "http", code } }]);
  expect(JSON.stringify(records)).not.toContain(second);
});

it("refuses a turn whose authority it did not issue", async () => {
  const { access, save } = dashboard();
  await save(first);
  const { authority } = await access.account.listAssistantModels();
  await expect(access.account.inferAssistant(inference, undefined, undefined, { ...authority })).rejects.toMatchObject({ code: "CHATGPT_AUTH_INVALID" });
});

it("refuses another origin before it reads the key", async () => {
  const fetchApi = provider(), { change } = dashboard(fetchApi);
  expect((await change({ action: "save", key: first }, "http://example.com")).status).toBe(403);
  expect(fetchApi).not.toHaveBeenCalled();
  expect(existsSync(keyFile)).toBe(false);
});

it("shares one key between two dashboards", async () => {
  const one = dashboard(), two = dashboard();
  await one.save(first);
  expect(two.access.read()).toEqual({ mode: "subscription", apiKeyAvailable: true });
  expect(two.access.set({ mode: "api-key", expectedMode: "subscription" })).toEqual(USING_KEY);
  await one.save(second);
  expect((await two.access.account.inferAssistant(inference)).responseId).toBe("second-key-reply");
  await one.remove();
  expect(two.access.read()).toEqual(NO_KEY);
  expect((await two.access.account.inferAssistant(inference)).responseId).toBe("subscription-reply");
});

it("keeps the other dashboard's key when it changed during the check", async () => {
  const check = Promise.withResolvers<Response>();
  const slow = dashboard(provider(() => check.promise)), other = dashboard();
  const pending = slow.save(second);
  await other.save(first);
  check.resolve(Response.json({ data: [{ id: model }] }));
  const refused = await pending;
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({ code: "CHATGPT_KEY_UNSAVED" });
  expect(readFileSync(keyFile, "utf8")).toBe(`OPENAI_API_KEY=${first}\n`);
});

it("refuses key turns and saves when the saved file stops being private, and removes that key", async () => {
  const { access, save, remove } = dashboard();
  await save(first);
  rmSync(keyFile);
  writeFileSync(keyFile, `OPENAI_API_KEY=${first}\n`, { mode: 0o644 });
  expect(access.read()).toEqual({ mode: "api-key", ...FILE_REFUSED });
  await expect(access.account.inferAssistant(inference)).rejects.toMatchObject({ code: "CHATGPT_AUTH_UNAVAILABLE" });
  const refused = await save(second);
  expect(await refused.json()).toMatchObject({ code: "CHATGPT_KEY_FILE_REFUSED" });
  expect(await (await remove()).json()).toEqual(NO_KEY);
  expect(existsSync(keyFile)).toBe(false);
});

it.each([["only the key", ""], ["other lines too", "OTHER=one\n"]])("never uses an exposed key again after a failed removal from a file with %s", async (_name, rest) => {
  const fetchApi = provider(), text = `OPENAI_API_KEY=${first}\n${rest}`, { access, save, remove } = dashboard(fetchApi);
  await save(first);
  writeFileSync(keyFile, text);
  chmodSync(keyFile, 0o644);
  chmodSync(directory, 0o500);
  try { expect(await (await remove()).json()).toMatchObject({ code: "CHATGPT_KEY_NOT_REMOVED" }); }
  finally { chmodSync(directory, 0o700); }
  expect(readFileSync(keyFile, "utf8")).toBe(text);
  expect(statSync(keyFile).mode & 0o777).toBe(0o644);
  expect(access.read()).toEqual({ mode: "api-key", ...FILE_REFUSED });
  fetchApi.mockClear();
  await expect(access.account.inferAssistant(inference)).rejects.toMatchObject({ code: "CHATGPT_AUTH_UNAVAILABLE" });
  const restarted = dashboard(fetchApi).access;
  expect(restarted.read()).toEqual({ mode: "subscription", ...FILE_REFUSED });
  expect((await restarted.account.inferAssistant(inference)).responseId).toBe("subscription-reply");
  expect(fetchApi).not.toHaveBeenCalled();
});

it("reports a linked folder without a key file and leaves its target alone", async () => {
  const target = join(directory, "elsewhere");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, join(directory, "linked"));
  keyFile = join(directory, "linked", "openai-api-key.env");
  const { access, remove } = dashboard();
  expect(access.read()).toEqual({ mode: "subscription", ...FILE_REFUSED });
  expect(await (await remove()).json()).toMatchObject({ code: "CHATGPT_KEY_NOT_REMOVED" });
  expect(existsSync(join(target, "openai-api-key.env"))).toBe(false);
});

it("tells a key file it cannot use or edit apart from no saved key", async () => {
  const text = `OPENAI_API_KEY="${first}\n${second}"\n`;
  writeFileSync(keyFile, text, { mode: 0o600 });
  const fetchApi = provider(), { save, remove, status } = dashboard(fetchApi);
  expect(JSON.parse(await status())).toMatchObject({ assistantAccess: { mode: "subscription", ...FILE_REFUSED } });
  expect(await (await save(second)).json()).toMatchObject({ code: "CHATGPT_KEY_FILE_REFUSED" });
  expect(fetchApi).not.toHaveBeenCalled();
  const kept = await (await remove()).text();
  expect(JSON.parse(kept)).toMatchObject({ code: "CHATGPT_KEY_NOT_REMOVED" });
  expect(kept).not.toContain(first);
  expect(readFileSync(keyFile, "utf8")).toBe(text);
});
