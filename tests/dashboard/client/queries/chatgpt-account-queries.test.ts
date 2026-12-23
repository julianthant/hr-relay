import assert from "node:assert/strict";
import { it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
const attemptId = "00000000-0000-4000-8000-000000000001";
const status = { account: { state: "signed-out" }, connection: { state: "refused", checkedAt: "2026-10-12T12:00:00.000Z", failureCode: "CHATGPT_ACCOUNT_EXPIRED" }, usage: { state: "unavailable", reason: "signed-out" } };
it("reads one strict account status envelope with GET and no manual connection command", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:3938", fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json(status); } });
  assert.deepEqual(await client.chatGptAccount(), status);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:3938/api/v1/settings/chatgpt-account");
  assert.equal(calls[0].init?.method ?? "GET", "GET");
  assert.equal("checkChatGptConnection" in client, false);
});
it("rejects old account reads and malformed nested statuses without retry", async () => {
  for (const body of [{ state: "signed-out" }, { ...status, connection: { ...status.connection, checkId: attemptId } }, { ...status, usage: { state: "available", resetAt: "2026-10-13T00:00:00Z" } }]) {
    let calls = 0;
    const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async () => { calls++; return Response.json(body); } });
    await assert.rejects(client.chatGptAccount(), { kind: "schema" }); assert.equal(calls, 1);
  }
});
it("uses the one typed client for strict account lifecycle requests without persistence", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:3938", fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/cancel")) return Response.json({ state: "cancelled", attemptId });
    if (url.endsWith(`/sign-in/${attemptId}`)) return Response.json({ state: "completed", attemptId, account: { state: "signed-out" } });
    if (url.endsWith("/sign-in")) return Response.json({ state: "started", attemptId, authorizationUrl: "https://auth.openai.com/api/accounts/authorize?state=synthetic", expiresAt: "2026-10-12T12:05:00.000Z" });
    return Response.json(status);
  } });
  assert.deepEqual(await client.chatGptAccount(), status);
  assert.equal((await client.startChatGptSignIn({ usePlan: true })).state, "started");
  assert.equal((await client.completeChatGptSignIn(attemptId)).state, "completed");
  assert.equal((await client.cancelChatGptSignIn(attemptId)).state, "cancelled");
  assert.deepEqual(calls.map(call => call.init?.method ?? "GET"), ["GET", "POST", "GET", "POST"]);
  for (const call of calls.filter(call => call.init?.method === "POST")) assert.equal(new Headers(call.init?.headers).get("origin"), "http://127.0.0.1:3938");
});
it("sends an API key change once and accepts only the connection it asked for", async () => {
  const bodies: unknown[] = [];
  let view = { mode: "api-key", apiKeyAvailable: true };
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async (url, init) => {
    assert.equal(url, "http://127.0.0.1/api/v1/settings/chatgpt-account/assistant-key");
    bodies.push(init?.body);
    return Response.json(view);
  } });
  assert.deepEqual(await client.changeAssistantKey?.({ action: "save", key: "synthetic-client-key" }), view);
  await assert.rejects(async () => client.changeAssistantKey?.({ action: "remove" }), { kind: "schema" });
  view = { mode: "subscription", apiKeyAvailable: false };
  assert.deepEqual(await client.changeAssistantKey?.({ action: "remove" }), view);
  assert.deepEqual(bodies, ['{"action":"save","key":"synthetic-client-key"}', '{"action":"remove"}', '{"action":"remove"}']);
});
it("rejects token-bearing, wrong-attempt and foreign authorization responses without retry", async () => {
  for (const body of [
    { state: "completed", attemptId: "00000000-0000-4000-8000-000000000002", account: { state: "signed-out" } },
    { state: "completed", attemptId, account: { state: "signed-out", accessToken: "synthetic" } },
  ]) {
    let calls = 0;
    const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async () => { calls++; return Response.json(body); } });
    await assert.rejects(client.completeChatGptSignIn(attemptId), { kind: "schema" }); assert.equal(calls, 1);
  }
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async () => Response.json({ state: "started", attemptId, authorizationUrl: "https://foreign.example/", expiresAt: "2026-10-12T12:05:00.000Z" }) });
  await assert.rejects(client.startChatGptSignIn({ usePlan: true }), { kind: "schema" });
});


it("posts exactly one explicit empty OCR test request through the existing mutation transport", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const signal = new AbortController().signal;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:3938", fetchImpl: async (url, init) => {
    calls.push({ url, init }); return Response.json({ state: "completed", model: "Synthetic OCR" });
  } });
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.testChatGptOcr(signal), { state: "completed", model: "Synthetic OCR" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:3938/api/v1/settings/chatgpt-account/test-ocr");
  assert.equal(calls[0].init?.method, "POST"); assert.equal(calls[0].init?.body, "{}"); assert.equal(calls[0].init?.signal, signal);
  assert.equal(new Headers(calls[0].init?.headers).get("origin"), "http://127.0.0.1:3938");
});

it("rejects extra private fields and untrusted OCR failure text without retry", async () => {
  for (const body of [
    { state: "completed", model: "Synthetic OCR", accessToken: "synthetic-private" },
    { state: "refused", code: "CHATGPT_OCR_FAILED", message: "synthetic-private" },
  ]) {
    let calls = 0;
    const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async () => { calls++; return Response.json(body); } });
    await assert.rejects(client.testChatGptOcr(), { kind: "schema" }); assert.equal(calls, 1);
  }
});


it("posts exactly one empty account check with its signal and rejects a malformed status", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [], signal = new AbortController().signal;
  let body: unknown = status;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:3938", fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json(body); } });
  assert.deepEqual(await client.checkChatGptAccount(signal), status);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:3938/api/v1/settings/chatgpt-account/check");
  assert.equal(calls[0].init?.method, "POST"); assert.equal(calls[0].init?.body, "{}"); assert.equal(calls[0].init?.signal, signal);
  body = { ...status, accessToken: "synthetic-private" };
  await assert.rejects(client.checkChatGptAccount(), { kind: "schema" });
});
