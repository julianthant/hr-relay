// @vitest-environment jsdom
import { chatGptStatusFixture } from "../../../../support/helpers/chatgpt-status-fixture.js";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import type { ChatGptAccountQueries } from "../../../../../src/dashboard/client/queries/chatgpt-account-queries.js";
import { createServedChatGptAccountPort, type ChatGptAccountPort } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ChatGptAccountStatusSchema, type AssistantAccessView, type ChatGptAccountView, type ChatGptSignInCompletion } from "../../../../../src/models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { account, attemptId, started, setup } from "./chatgpt-account-model.served-fixture.js";

it("opens synchronously, retains expiry and plan state, and never writes browser storage", async () => {
  const storageBefore = { local: localStorage.length, session: sessionStorage.length };
  const f = setup(); try {
    assert.deepEqual(f.port.getSnapshot(), { state: "loading" });
    await f.port.refresh(); assert.equal(f.port.getResource().state, "empty");
    const signing = f.port.signIn({ usePlan: true });
    assert.deepEqual(f.calls.slice(0, 3), ["read", "open", "start"]);
    await signing; assert.deepEqual(f.port.getSnapshot(), account);
    assert.equal(f.port.getResource().state, "loaded");
    assert.equal(f.calls.filter(call => call === "start").length, 1);
    assert.deepEqual({ local: localStorage.length, session: sessionStorage.length }, storageBefore);
  } finally { f.port.dispose(); }
});
it("publishes a key file that became unusable while the choice stayed the same", async () => {
  const noKey = { mode: "subscription", apiKeyAvailable: false } as const, refused = { ...noKey, apiKeyProblem: "CHATGPT_KEY_FILE_REFUSED" } as const;
  let assistantAccess: AssistantAccessView = noKey;
  const f = setup({ chatGptAccount: async () => ({ ...chatGptStatusFixture({ state: "signed-out" }), assistantAccess }) });
  try {
    await f.port.refresh();
    assert.deepEqual(f.port.getAssistantAccess?.(), noKey);
    assistantAccess = refused;
    await f.port.refresh();
    assert.deepEqual(f.port.getAssistantAccess?.(), refused);
  } finally { f.port.dispose(); }
});
it("preserves failed, refused and uncertain outcomes with one uncertain state read and no redispatch", async () => {
  const uncertain = Promise.withResolvers<void>();
  const f = setup({ completeChatGptSignIn: async () => { throw new Error("synthetic lost response"); } });
  try {
    await f.port.refresh();
    const unsubscribe = f.port.subscribe(() => { if (f.port.getResource().state === "uncertain") uncertain.resolve(); });
    const signing = f.port.signIn({ usePlan: true });
    await uncertain.promise;
    assert.equal(f.port.getResource().state, "uncertain");
    assert.equal(f.calls.filter(call => call === "read").length, 2);
    assert.equal(f.calls.filter(call => call === "start").length, 1);
    f.port.dispose(); await signing; unsubscribe();
  } finally { f.port.dispose(); }
  const refused = setup({ startChatGptSignIn: async () => ({ state: "refused", code: "CHATGPT_AUTH_BUSY", message: ERROR_CATALOG.CHATGPT_AUTH_BUSY.text }) });
  try { await refused.port.refresh(); await refused.port.signIn({ usePlan: true }); assert.equal(refused.port.getResource().state, "refused"); assert.equal(refused.calls.filter(call => call === "read").length, 1); } finally { refused.port.dispose(); }
  const failed = setup({ chatGptAccount: async () => { throw new Error("secret diagnostic"); } });
  try { await failed.port.refresh(); assert.equal(failed.port.getResource().state, "failed"); assert.doesNotMatch(JSON.stringify(failed.port.getSnapshot()), /secret/u); } finally { failed.port.dispose(); }
});
it("refuses a blocked popup before dispatch and cancels once when navigation fails", async () => {
  const blocked = setup({}, () => undefined);
  try { await blocked.port.refresh(); await blocked.port.signIn({ usePlan: true }); assert.deepEqual(blocked.calls, ["read"]); assert.equal(blocked.port.getResource().state, "refused"); } finally { blocked.port.dispose(); }
  let closed = 0;
  const failed = setup({}, () => ({ navigate: () => { throw new Error("popup closed"); }, close: () => { closed++; } }));
  try { await failed.port.refresh(); await failed.port.signIn({ usePlan: true }); assert.deepEqual(failed.calls, ["read", "start", "cancel"]); assert.equal(closed, 1); assert.equal(failed.port.getResource().state, "refused"); } finally { failed.port.dispose(); }
});
it("suppresses stale reads and completion settlements and resumes the original signing-in attempt", async () => {
  const old = Promise.withResolvers<ChatGptAccountView>(); let reads = 0;
  const stale = setup({ chatGptAccount: async () => chatGptStatusFixture(await (++reads === 1 ? old.promise : Promise.resolve(account))) });
  try { const first = stale.port.refresh(); const second = stale.port.refresh(); assert.equal(first, second); old.resolve(account); await first; assert.deepEqual(stale.port.getSnapshot(), account); assert.equal(reads, 1); } finally { stale.port.dispose(); }
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  const resumed = setup({ chatGptAccount: async () => chatGptStatusFixture({ state: "signing-in", attemptId, expiresAt: started.expiresAt, authorizationUrl: started.authorizationUrl, account: { state: "signed-out" } }), completeChatGptSignIn: id => { assert.equal(id, attemptId); return completion.promise; } });
  const refreshing = resumed.port.refresh(); await vi.waitFor(() => { assert.equal(resumed.port.getSnapshot().state, "signing-in"); }); assert.deepEqual(resumed.port.getResource(), { state: "loading", attemptId });
  const pendingSnapshot = resumed.port.getSnapshot();
  assert.deepEqual(pendingSnapshot, { state: "signing-in", attemptId, expiresAt: started.expiresAt, authorizationUrl: started.authorizationUrl });
  resumed.port.dispose(); completion.resolve({ state: "completed", attemptId, account }); await refreshing;
  assert.deepEqual(resumed.port.getSnapshot(), pendingSnapshot); assert.equal(resumed.calls.includes("start"), false);
});
it("reads current state once at connected expiry without starting sign-in", async () => {
  vi.useFakeTimers(); let reads = 0, now = Date.parse("2026-10-12T12:59:59.000Z");
  const queries: ChatGptAccountQueries = { checkChatGptAccount: async () => chatGptStatusFixture(reads === 1 ? account : { state: "expired" }), signOutChatGpt: async () => ({ state: "signed-out", remoteRevocation: "confirmed" }), testChatGptOcr: async () => ({ state: "completed", model: "Synthetic OCR" }), chatGptAccount: async () => { reads++; return chatGptStatusFixture(reads === 1 ? account : { state: "expired" }); }, startChatGptSignIn: async () => started, completeChatGptSignIn: async () => ({ state: "completed", attemptId, account }), cancelChatGptSignIn: async () => ({ state: "cancelled", attemptId }) };
  const port = createServedChatGptAccountPort(queries, { nowMs: () => now });
  const visiblePort: ChatGptAccountPort = port;
  const subscribe = visiblePort.subscribeForeground ?? visiblePort.subscribe;
  const stop = subscribe(() => undefined);
  const stopSecond = subscribe(() => undefined);
  try {
    await port.refresh();
    now += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    assert.equal(reads, 2);
    assert.deepEqual(port.getResource(), { state: "failed", code: "CHATGPT_ACCOUNT_EXPIRED", account: { state: "expired" } });
  } finally {
    stopSecond();
    stop();
    port.dispose();
    vi.useRealTimers();
  }
});

it("closes its owned popup immediately on disposal while completion is pending", async () => {
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  const f = setup({ completeChatGptSignIn: () => completion.promise });
  await f.port.refresh();
  const signing = f.port.signIn({ usePlan: true });
  await Promise.resolve();
  assert.equal(f.calls.includes("close"), false);
  const pendingSnapshot = f.port.getSnapshot();
  assert.equal(pendingSnapshot.state, "signing-in");
  f.port.dispose();
  assert.equal(f.calls.filter(call => call === "close").length, 1);
  completion.resolve({ state: "completed", attemptId, account }); await signing;
  assert.equal(f.calls.filter(call => call === "close").length, 1);
  assert.deepEqual(f.port.getSnapshot(), pendingSnapshot);
});

it("bounds account snapshots and retains the exact verified account on refresh failure", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(await (++reads === 1 ? Promise.resolve(account) : new Promise(() => {}))) });
  try {
    await f.port.refresh();
    const first = f.port.refresh(), second = f.port.refresh(); assert.equal(first, second);
    await vi.advanceTimersByTimeAsync(29_999);
    assert.deepEqual(f.port.getSnapshot(), account);
    await vi.advanceTimersByTimeAsync(1); await first;
    const resource = f.port.getResource(); assert.equal(resource.state, "failed");
    assert.ok("account" in resource); assert.deepEqual(resource.account, account); assert.equal(reads, 2);
  } finally { f.port.dispose(); vi.useRealTimers(); }
});
it("keeps the declared expiry when completion hangs beyond its deadline without redispatch", async () => {
  vi.useFakeTimers();
  const f = setup({ completeChatGptSignIn: () => new Promise(() => {}) });
  try {
    await f.port.refresh();
    let settled = false;
    const signing = f.port.signIn({ usePlan: true }).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(300_000); assert.equal(settled, true); assert.equal(f.calls.includes("close"), true);
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
    await vi.advanceTimersByTimeAsync(10_000); await signing;
    assert.deepEqual(f.port.getResource(), { state: "refused", code: "CHATGPT_AUTH_EXPIRED" }); assert.equal(f.calls.filter(call => call === "start").length, 1);
    assert.equal(f.calls.filter(call => call === "read").length, 1); assert.equal(f.calls.filter(call => call === "close").length, 1);
  } finally { f.port.dispose(); vi.useRealTimers(); }
});

it.each(["focus", "visibilitychange"] as const)("rechecks the original sign-in on %s through the real client without reloading or redispatching", async event => {
  const first = Promise.withResolvers<Response>(), requested = Promise.withResolvers<void>();
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let completionSignal: AbortSignal | null | undefined;
  let completions = 0, starts = 0, reads = 0;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async (url, init) => {
    if (url.endsWith(`/sign-in/${attemptId}`)) {
      completions++;
      if (completions === 1) { completionSignal = init?.signal; requested.resolve(); return first.promise; }
      return Response.json({ state: "completed", attemptId, account });
    }
    if (url.endsWith("/sign-in")) { starts++; return Response.json(started); }
    if (url.endsWith("/check")) { assert.equal(init?.method, "POST"); assert.equal(init.body, "{}"); return Response.json(chatGptStatusFixture(account)); }
    reads++; return Response.json(chatGptStatusFixture(reads === 1 ? { state: "signed-out" } : account));
  } });
  const port = createServedChatGptAccountPort(client, { nowMs: () => Date.parse("2026-10-12T12:00:00.000Z"), open: () => ({ navigate() {}, close() {} }) });
  try {
    await port.refresh();
    const signing = port.signIn({ usePlan: true });
    await requested.promise;
    assert.equal(port.getSnapshot().state, "signing-in");
    (event === "focus" ? window : document).dispatchEvent(new Event(event));
    await signing;
    assert.equal(completionSignal?.aborted, true);
    assert.deepEqual(port.getSnapshot(), account);
    assert.equal(port.getResource().state, "loaded");
    assert.equal(starts, 1); assert.equal(reads, 2); assert.equal(completions, 2);
    first.resolve(Response.json({ state: "completed", attemptId, account: { state: "signed-out" } }));
    await Promise.resolve();
    window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange"));
    assert.deepEqual(port.getSnapshot(), account); assert.equal(completions, 2);
  } finally { first.resolve(Response.json({ state: "completed", attemptId, account })); port.dispose(); visible.mockRestore(); }
});

it("rechecks a lost completion on return and preserves the original attempt's closure refusal", async () => {
  let completions = 0, reads = 0;
  const uncertain = Promise.withResolvers<void>();
  const f = setup({
    chatGptAccount: async () => chatGptStatusFixture(++reads === 1 ? { state: "signed-out" } : { state: "signing-in", attemptId, expiresAt: started.expiresAt, authorizationUrl: started.authorizationUrl, account: { state: "signed-out" } }),
    completeChatGptSignIn: async id => {
      assert.equal(id, attemptId);
      if (++completions === 1) throw new Error("Synthetic lost completion");
      return { state: "refused", attemptId, code: "CHATGPT_RESOURCE_CLOSURE_UNPROVED", message: ERROR_CATALOG.CHATGPT_RESOURCE_CLOSURE_UNPROVED.text };
    },
  });
  try {
    await f.port.refresh();
    const unsubscribe = f.port.subscribe(() => { if (f.port.getResource().state === "uncertain") uncertain.resolve(); });
    const signing = f.port.signIn({ usePlan: true });
    await uncertain.promise;
    assert.equal(f.port.getSnapshot().state, "unavailable");
    window.dispatchEvent(new Event("focus"));
    await signing; unsubscribe();
    const resource = f.port.getResource(); assert.equal(resource.state, "refused");
    assert.ok("code" in resource); assert.equal(resource.code, "CHATGPT_RESOURCE_CLOSURE_UNPROVED");
    assert.equal(completions, 2); assert.equal(reads, 2); assert.equal(f.calls.filter(call => call === "start").length, 1);
  } finally { f.port.dispose(); }
});

it.each(["completed", "closure-refused"] as const)("recovers the original %s settlement after lost delivery reconciles to a connected account", async settlement => {
  const uncertain = Promise.withResolvers<void>();
  let completions = 0, reads = 0;
  const f = setup({
    chatGptAccount: async () => chatGptStatusFixture(++reads === 1 ? { state: "signed-out" } : account),
    completeChatGptSignIn: async id => {
      assert.equal(id, attemptId);
      if (++completions === 1) throw new Error("Synthetic lost successful delivery");
      return settlement === "completed" ? { state: "completed", attemptId, account }
        : { state: "uncertain", attemptId, code: "CHATGPT_RESOURCE_CLOSURE_UNPROVED", message: ERROR_CATALOG.CHATGPT_RESOURCE_CLOSURE_UNPROVED.text };
    },
  });
  try {
    await f.port.refresh();
    const unsubscribe = f.port.subscribe(() => { if (f.port.getResource().state === "uncertain") uncertain.resolve(); });
    const signing = f.port.signIn({ usePlan: true });
    await uncertain.promise;
    assert.deepEqual(f.port.getSnapshot(), { state: "unavailable", code: "CHATGPT_AUTH_UNAVAILABLE", message: ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text, account });
    window.dispatchEvent(new Event("focus"));
    await signing; unsubscribe();
    if (settlement === "completed") { assert.deepEqual(f.port.getSnapshot(), account); assert.equal(f.port.getResource().state, "loaded"); }
    else assert.deepEqual(f.port.getResource(), { state: "uncertain", code: "CHATGPT_RESOURCE_CLOSURE_UNPROVED", account });
    assert.equal(completions, 2); assert.equal(reads, 3); assert.equal(f.calls.filter(call => call === "start").length, 1);
  } finally { f.port.dispose(); }
});

it("keeps the original deadline after a lost completion reconciles to connected and return never arrives", async () => {
  vi.useFakeTimers();
  let reads = 0, completions = 0;
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(++reads === 1 ? { state: "signed-out" } : account),
    completeChatGptSignIn: async () => { completions++; throw new Error("Synthetic lost delivery"); } });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(f.port.getResource().state, "uncertain");
    await vi.advanceTimersByTimeAsync(299_999); assert.equal(f.port.getSnapshot().state, "unavailable");
    await vi.advanceTimersByTimeAsync(1); await signing;
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
    window.dispatchEvent(new Event("focus"));
    assert.equal(completions, 1); assert.equal(reads, 2);
  } finally { f.port.dispose(); vi.useRealTimers(); }
});

it.each(["before", "during"] as const)("does not publish a cached connected replay after another tab signs out %s replay delivery", async timing => {
  const first = Promise.withResolvers<Response>(), replay = Promise.withResolvers<Response>();
  const initialRequest = Promise.withResolvers<void>(), replayRequest = Promise.withResolvers<void>();
  let persisted: ChatGptAccountView = { state: "signed-out" };
  let starts = 0, completions = 0, reads = 0, signOuts = 0;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async (url, init) => {
    if (url.endsWith(`/sign-in/${attemptId}`)) {
      assert.equal(init?.method, undefined);
      if (++completions === 1) { initialRequest.resolve(); return first.promise; }
      replayRequest.resolve(); return replay.promise;
    }
    if (url.endsWith("/sign-in")) { starts++; return Response.json(started); }
    reads++; return Response.json(chatGptStatusFixture(persisted));
  } });
  const signOutElsewhere = () => { signOuts++; persisted = { state: "signed-out" }; };
  const port = createServedChatGptAccountPort(client, { nowMs: () => Date.parse("2026-10-12T12:00:00.000Z"), open: () => ({ navigate() {}, close() {} }) });
  const published: string[] = [];
  try {
    await port.refresh();
    const unsubscribe = port.subscribe(() => { published.push(port.getSnapshot().state); });
    const signing = port.signIn({ usePlan: true });
    await initialRequest.promise;
    persisted = account;
    if (timing === "before") signOutElsewhere();
    window.dispatchEvent(new Event("focus"));
    await replayRequest.promise;
    if (timing === "during") signOutElsewhere();
    replay.resolve(Response.json({ state: "completed", attemptId, account }));
    await signing;
    assert.deepEqual(port.getSnapshot(), { state: "signed-out" });
    assert.deepEqual(port.getResource(), { state: "empty", account: { state: "signed-out" } });
    assert.equal(published.includes("connected"), false);
    assert.equal(starts, 1); assert.equal(signOuts, 1); assert.equal(completions, 2); assert.equal(reads, 2);
    first.resolve(Response.json({ state: "completed", attemptId, account }));
    await Promise.resolve(); assert.deepEqual(port.getSnapshot(), { state: "signed-out" });
    unsubscribe();
  } finally { first.resolve(Response.json({ state: "completed", attemptId, account })); replay.resolve(Response.json({ state: "completed", attemptId, account })); port.dispose(); }
});


it("retains one visible renewal after an earlier connected check arrives past expiry", async () => {
  vi.useFakeTimers();
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const held = Promise.withResolvers<ReturnType<typeof chatGptStatusFixture>>();
  let checks = 0;
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(account),
    checkChatGptAccount: async () => ++checks === 2 ? held.promise : chatGptStatusFixture(account) });
  const port: ChatGptAccountPort = f.port;
  const stop = (port.subscribeForeground ?? port.subscribe)(() => undefined);
  try {
    await f.port.refresh();
    await vi.advanceTimersByTimeAsync(3_599_000);
    const oldRead = f.port.refresh();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(checks, 2);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(1_000);
    held.resolve(chatGptStatusFixture(account));
    await oldRead;
    assert.deepEqual(f.port.getSnapshot(), { state: "expired" });
    assert.equal(checks, 2);

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(checks, 3);
    assert.deepEqual(f.port.getResource(), { state: "failed", code: "CHATGPT_AUTH_UNAVAILABLE", account: { state: "expired" } });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(checks, 3);
  } finally {
    held.resolve(chatGptStatusFixture(account));
    stop();
    f.port.dispose();
    vi.useRealTimers();
  }
});

it.each([
  { reason: "a usage refusal delivered after expiry", failEarly: false, failure: "CHATGPT_USAGE_UNAVAILABLE" },
  { reason: "an auth refusal delivered after expiry", failEarly: false, failure: "CHATGPT_AUTH_UNAVAILABLE" },
  { reason: "an auth refusal delivered before expiry", failEarly: true, failure: "CHATGPT_AUTH_UNAVAILABLE" },
  { reason: "a rejection delivered after expiry", failEarly: false, failure: undefined },
  { reason: "a rejection delivered before expiry", failEarly: true, failure: undefined },
] as const)("keeps one guarded recovery after $reason", async ({ failEarly, failure }) => {
  vi.useFakeTimers();
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const held = Promise.withResolvers<ReturnType<typeof chatGptStatusFixture>>();
  let checks = 0;
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(account),
    checkChatGptAccount: async () => {
      checks++;
      if (checks === 2) return held.promise;
      if (checks === 3) throw new Error("Synthetic recovery rejection");
      return chatGptStatusFixture(account);
    },
  });
  const port: ChatGptAccountPort = f.port;
  const stop = (port.subscribeForeground ?? port.subscribe)(() => undefined);
  const fail = () => {
    if (failure === undefined) held.reject(new Error("Synthetic status rejection"));
    else {
      const unavailable = chatGptStatusFixture({ state: "unavailable", code: failure, message: ERROR_CATALOG[failure].text });
      held.resolve(ChatGptAccountStatusSchema.parse({ ...unavailable, connection: { ...unavailable.connection, failureCode: failure } }));
    }
  };
  try {
    await f.port.refresh();
    await vi.advanceTimersByTimeAsync(3_599_000);
    const oldRead = f.port.refresh();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(checks, 2);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    if (failEarly) {
      fail();
      await oldRead;
      assert.deepEqual(f.port.getResource(), { state: "failed", code: "CHATGPT_AUTH_UNAVAILABLE", account });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    if (!failEarly) fail();
    await oldRead;
    assert.equal(checks, 2);

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(checks, 3);
    assert.deepEqual(f.port.getResource(), { state: "failed", code: "CHATGPT_AUTH_UNAVAILABLE", account: { state: "expired" } });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(checks, 3);
  } finally {
    held.resolve(chatGptStatusFixture(account));
    stop();
    f.port.dispose();
    vi.useRealTimers();
  }
});
