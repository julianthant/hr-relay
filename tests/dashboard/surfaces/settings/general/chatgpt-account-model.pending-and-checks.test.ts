// @vitest-environment jsdom
import { chatGptStatusFixture } from "../../../../support/helpers/chatgpt-status-fixture.js";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import type { ChatGptAccountQueries } from "../../../../../src/dashboard/client/queries/chatgpt-account-queries.js";
import { createServedChatGptAccountPort, type ChatGptAccountPort } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ChatGptAccountStateSchema, ChatGptAccountStatusSchema, ChatGptSignInStartSchema, type ChatGptSignInCompletion } from "../../../../../src/models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { account, attemptId, started, setup } from "./chatgpt-account-model.served-fixture.js";

it("shows the original pending attempt and cancels it without accepting a late completion", async () => {
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  const f = setup({ completeChatGptSignIn: () => completion.promise });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    for (let tick = 0; tick < 4; tick++) await Promise.resolve();
    assert.deepEqual(f.port.getSnapshot(), { state: "signing-in", attemptId, expiresAt: started.expiresAt, authorizationUrl: started.authorizationUrl });
    await f.port.cancelSignIn();
    assert.equal(f.calls.filter(call => call === "cancel").length, 1);
    assert.deepEqual(f.port.getSnapshot(), { state: "signed-out" });
    completion.resolve({ state: "completed", attemptId, account }); await signing;
    assert.deepEqual(f.port.getSnapshot(), { state: "signed-out" });
  } finally { completion.resolve({ state: "completed", attemptId, account }); f.port.dispose(); }
});

it("shows expiry at the returned attempt deadline and permits a fresh sign-in", async () => {
  vi.useFakeTimers();
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  const f = setup({ completeChatGptSignIn: () => completion.promise });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    await vi.advanceTimersByTimeAsync(299_999);
    assert.equal(f.port.getSnapshot().state, "signing-in");
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
    assert.equal(f.calls.filter(call => call === "close").length, 1);
    completion.resolve({ state: "completed", attemptId, account }); await signing;
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
    await f.port.signIn({ usePlan: true });
    assert.equal(f.calls.filter(call => call === "start").length, 2);
  } finally { completion.resolve({ state: "completed", attemptId, account }); f.port.dispose(); vi.useRealTimers(); }
});

it("keeps waiting through a ten-minute attempt rather than applying the five-minute default read limit", async () => {
  vi.useFakeTimers();
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  const tenMinutes = ChatGptSignInStartSchema.parse({ ...started, expiresAt: "2026-10-12T12:10:00.000Z" });
  const f = setup({ startChatGptSignIn: async () => tenMinutes, completeChatGptSignIn: () => completion.promise });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    await vi.advanceTimersByTimeAsync(310_000);
    assert.equal(f.port.getSnapshot().state, "signing-in");
    await vi.advanceTimersByTimeAsync(290_000);
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
    await signing;
  } finally { completion.resolve({ state: "completed", attemptId, account }); f.port.dispose(); vi.useRealTimers(); }
});

it("dispatches cancellation once and preserves an uncertain cancellation instead of inventing sign-out", async () => {
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  const cancellation = Promise.withResolvers<Awaited<ReturnType<ChatGptAccountQueries["cancelChatGptSignIn"]>>>();
  let cancellations = 0;
  const f = setup({ completeChatGptSignIn: () => completion.promise, cancelChatGptSignIn: () => { cancellations++; return cancellation.promise; } });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    for (let tick = 0; tick < 4; tick++) await Promise.resolve();
    const cancelling = f.port.cancelSignIn();
    await f.port.cancelSignIn();
    assert.equal(cancellations, 1);
    cancellation.resolve({ state: "uncertain", code: "CHATGPT_AUTH_UNAVAILABLE", message: ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text });
    await cancelling;
    assert.equal(f.port.getResource().state, "uncertain");
    assert.equal(f.port.getSnapshot().state, "unavailable");
    completion.resolve({ state: "completed", attemptId, account }); await signing;
    assert.equal(f.port.getSnapshot().state, "unavailable");
  } finally { completion.resolve({ state: "completed", attemptId, account }); f.port.dispose(); }
});

it("reconciles a Cancel refusal racing a successful sign-in without losing the verified account", async () => {
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  let reads = 0;
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(++reads === 1 ? { state: "signed-out" } : account),
    completeChatGptSignIn: () => completion.promise,
    cancelChatGptSignIn: async () => ({ state: "refused", code: "CHATGPT_AUTH_INVALID", message: ERROR_CATALOG.CHATGPT_AUTH_INVALID.text }) });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    for (let tick = 0; tick < 4; tick++) await Promise.resolve();
    await f.port.cancelSignIn();
    assert.deepEqual(f.port.getResource(), { state: "refused", code: "CHATGPT_AUTH_INVALID", account });
    assert.deepEqual(f.port.getSnapshot(), { state: "unavailable", code: "CHATGPT_AUTH_INVALID", message: ERROR_CATALOG.CHATGPT_AUTH_INVALID.text, account });
    completion.resolve({ state: "completed", attemptId, account }); await signing;
    assert.equal(reads, 2);
  } finally { completion.resolve({ state: "completed", attemptId, account }); f.port.dispose(); }
});

it("bounds a hung Cancel, keeps its outcome uncertain, and expires the original attempt", async () => {
  vi.useFakeTimers();
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  let reads = 0;
  const pending = { state: "signing-in" as const, attemptId, expiresAt: started.expiresAt, authorizationUrl: started.authorizationUrl, account: { state: "signed-out" as const } };
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(++reads === 1 ? { state: "signed-out" } : pending),
    completeChatGptSignIn: () => completion.promise, cancelChatGptSignIn: () => new Promise(() => {}) });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    await vi.advanceTimersByTimeAsync(0);
    const cancelling = f.port.cancelSignIn();
    await vi.advanceTimersByTimeAsync(10_000); await cancelling;
    assert.equal(f.port.getResource().state, "uncertain");
    assert.deepEqual(f.port.getSnapshot(), { state: "unavailable", code: "CHATGPT_AUTH_UNAVAILABLE", message: ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text, account: pending });
    await vi.advanceTimersByTimeAsync(290_000);
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
    completion.resolve({ state: "completed", attemptId, account }); await signing;
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
  } finally { completion.resolve({ state: "completed", attemptId, account }); f.port.dispose(); vi.useRealTimers(); }
});

it("honors ten-minute expiry through the real query and transport, aborting the bounded completion", async () => {
  vi.useFakeTimers();
  let completionSignal: AbortSignal | null | undefined;
  let completions = 0, reads = 0;
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1", fetchImpl: async (url, init) => {
    if (url.endsWith(`/sign-in/${attemptId}`)) {
      completions++;
      completionSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new DOMException("Synthetic completion aborted", "AbortError")), { once: true }); });
    }
    if (url.endsWith("/sign-in")) return Response.json({ ...started, expiresAt: "2026-10-12T12:10:00.000Z" });
    reads++; return Response.json(chatGptStatusFixture({ state: "signed-out" }));
  } });
  const port = createServedChatGptAccountPort(client, { nowMs: () => Date.parse("2026-10-12T12:00:00.000Z"), open: () => ({ navigate() {}, close() {} }) });
  try {
    await port.refresh();
    const signing = port.signIn({ usePlan: true });
    await vi.advanceTimersByTimeAsync(310_000);
    assert.equal(port.getSnapshot().state, "signing-in");
    assert.equal(completionSignal?.aborted, false);
    await vi.advanceTimersByTimeAsync(290_000); await signing;
    assert.deepEqual(port.getSnapshot(), { state: "sign-in-expired" });
    assert.equal(completionSignal?.aborted, true);
    assert.equal(completions, 1); assert.equal(reads, 1);
  } finally { port.dispose(); vi.useRealTimers(); }
});

it("expires a new pending attempt observed after confirmed cancellation", async () => {
  vi.useFakeTimers();
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  let reads = 0;
  const next = { state: "signing-in" as const, attemptId: "00000000-0000-4000-8000-000000000002", expiresAt: started.expiresAt, authorizationUrl: started.authorizationUrl, account: { state: "signed-out" as const } };
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(++reads === 1 ? { state: "signed-out" } : next), completeChatGptSignIn: () => completion.promise });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    await vi.advanceTimersByTimeAsync(0);
    await f.port.cancelSignIn();
    assert.deepEqual(f.port.getSnapshot(), { state: "unavailable", code: "CHATGPT_AUTH_UNAVAILABLE", message: ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text, account: next });
    await vi.advanceTimersByTimeAsync(300_000);
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
    completion.resolve({ state: "completed", attemptId, account }); await signing;
    assert.deepEqual(f.port.getSnapshot(), { state: "sign-in-expired" });
  } finally { completion.resolve({ state: "completed", attemptId, account }); f.port.dispose(); vi.useRealTimers(); }
});

it("publishes the actual unverified resource whenever its unavailable snapshot is observed", async () => {
  const unavailable = ChatGptAccountStateSchema.parse({ state: "unavailable", code: "CHATGPT_USAGE_UNAVAILABLE", message: ERROR_CATALOG.CHATGPT_USAGE_UNAVAILABLE.text });
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(unavailable) });
  const observed: ReturnType<typeof f.port.getResource>[] = [];
  const unsubscribe = f.port.subscribe(() => {
    if (f.port.getSnapshot().state === "unavailable") observed.push(f.port.getResource());
  });
  try {
    await f.port.refresh();
    assert.ok(observed.length > 0);
    for (const resource of observed) {
      assert.equal(resource.state, "failed"); assert.ok("code" in resource);
      assert.equal(resource.code, "CHATGPT_USAGE_UNAVAILABLE");
    }
  } finally { unsubscribe(); f.port.dispose(); }
});

it("signOut forgets the connected account, and a refused disconnect leaves it connected with its catalog code", async () => {
  let outcome: Awaited<ReturnType<ChatGptAccountQueries["signOutChatGpt"]>> = { state: "refused", code: "CHATGPT_CREDENTIAL_CONFLICT", message: ERROR_CATALOG.CHATGPT_CREDENTIAL_CONFLICT.text };
  const f = setup({ signOutChatGpt: async () => outcome });
  try {
    await f.port.refresh(); await f.port.signIn({ usePlan: true });
    assert.equal(f.port.getSnapshot().state, "connected");
    assert.equal(await f.port.signOut(), "CHATGPT_CREDENTIAL_CONFLICT");
    assert.deepEqual(f.port.getSnapshot(), account);
    outcome = { state: "signed-out", remoteRevocation: "confirmed" };
    assert.equal(await f.port.signOut(), undefined);
    assert.deepEqual(f.port.getSnapshot(), { state: "signed-out" });
  } finally { f.port.dispose(); }
});

it("renews an expired account through one guarded check before it is shown", async () => {
  const f = setup({ chatGptAccount: async () => ({ ...chatGptStatusFixture({ state: "expired" }), connection: { state: "unchecked", checkedAt: null, failureCode: null } }),
    checkChatGptAccount: async () => { f.calls.push("check"); return chatGptStatusFixture(account); } });
  const published: string[] = [], unsubscribe = f.port.subscribe(() => { published.push(f.port.getSnapshot().state); });
  try {
    await f.port.refresh();
    assert.deepEqual(f.port.getSnapshot(), account); assert.deepEqual(f.calls, ["check"]);
    assert.equal(published.includes("expired"), false);
  } finally { unsubscribe(); f.port.dispose(); }
});

it("checks a signed-in account after a sign-in and never checks one that is signed out or signing in", async () => {
  const f = setup();
  try {
    await f.port.refresh(); assert.deepEqual(f.calls, ["read"]);
    await f.port.signIn({ usePlan: true });
    assert.deepEqual(f.calls.slice(-3), ["read", "check", "close"]);
  } finally { f.port.dispose(); }
  const pending = setup({ completeChatGptSignIn: () => new Promise(() => {}), chatGptAccount: async () => chatGptStatusFixture({ state: "signing-in", attemptId, expiresAt: started.expiresAt, authorizationUrl: started.authorizationUrl, account: { state: "signed-out" } }) });
  try {
    void pending.port.refresh();
    await vi.waitFor(() => { assert.equal(pending.port.getSnapshot().state, "signing-in"); });
    assert.equal(pending.calls.includes("check"), false);
  } finally { pending.port.dispose(); }
});

it("shows a connected account whose check did not complete as failed, and recovers it on the next refresh", async () => {
  const unproved = { ...chatGptStatusFixture(account), connection: { state: "refused" as const, checkedAt: started.expiresAt, failureCode: "CHATGPT_CONNECTION_FAILED" as const } };
  let checks = 0;
  const f = setup({ chatGptAccount: async () => unproved, checkChatGptAccount: async () => ++checks === 1 ? unproved : chatGptStatusFixture(account) });
  try {
    await f.port.refresh();
    assert.deepEqual(f.port.getResource(), { state: "failed", code: "CHATGPT_CONNECTION_FAILED", account });
    await f.port.refresh();
    assert.deepEqual(f.port.getSnapshot(), account); assert.equal(checks, 2);
  } finally { f.port.dispose(); }
});

it("bounds a hung check and aborts it on disposal", async () => {
  vi.useFakeTimers();
  const signals: (AbortSignal | undefined)[] = [];
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture(account), checkChatGptAccount: signal => { signals.push(signal); return new Promise(() => {}); } });
  try {
    const bounded = f.port.refresh();
    await vi.advanceTimersByTimeAsync(30_000); await bounded;
    assert.equal(f.port.getResource().state, "failed"); assert.equal(signals[0]?.aborted, true);
    const disposed = f.port.refresh();
    await vi.advanceTimersByTimeAsync(0); assert.equal(signals[1]?.aborted, false);
    f.port.dispose(); await disposed;
    assert.equal(signals[1]?.aborted, true);
  } finally { f.port.dispose(); vi.useRealTimers(); }
});

it("keeps a refused check of an expired account failed and retryable until a later check renews it", async () => {
  let checks = 0;
  const f = setup({ chatGptAccount: async () => chatGptStatusFixture({ state: "expired" }), checkChatGptAccount: async () => ++checks === 1 ? chatGptStatusFixture({ state: "expired" }) : chatGptStatusFixture(account) });
  try {
    await f.port.refresh();
    assert.deepEqual(f.port.getResource(), { state: "failed", code: "CHATGPT_ACCOUNT_EXPIRED", account: { state: "expired" } });
    await f.port.refresh();
    assert.deepEqual(f.port.getResource(), { state: "loaded", account }); assert.equal(f.calls.includes("start"), false);
  } finally { f.port.dispose(); }
});

for (const failure of ["hung", "rejected"] as const)
  it(`settles a confirmed sign-in before its ${failure} check and offers account Retry past the old sign-in deadline`, async () => {
    vi.useFakeTimers();
    let checks = 0;
    const f = setup({ checkChatGptAccount: () => ++checks > 1 ? Promise.resolve(chatGptStatusFixture(account))
      : new Promise((_, reject) => { if (failure === "rejected") setTimeout(() => reject(new Error("synthetic lost check")), 1_000); }) });
    try {
      await f.port.refresh();
      const signing = f.port.signIn({ usePlan: true });
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(f.port.getChecking(), true); assert.notEqual(f.port.getSnapshot().state, "signing-in");
      await vi.advanceTimersByTimeAsync(10 * 60_000); await signing;
      assert.deepEqual(f.port.getResource(), { state: "failed", code: "CHATGPT_AUTH_UNAVAILABLE", account });
      assert.equal(f.port.getChecking(), false);
      await f.port.refresh();
      assert.deepEqual(f.port.getSnapshot(), account); assert.equal(f.calls.filter(call => call === "start").length, 1);
    } finally { f.port.dispose(); vi.useRealTimers(); }
  });

it("withholds a connected account read after Cancel until its guarded check settles", async () => {
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  const check = Promise.withResolvers<ReturnType<typeof chatGptStatusFixture>>();
  let stored = false;
  const f = setup({ completeChatGptSignIn: () => completion.promise,
    chatGptAccount: async () => chatGptStatusFixture(stored ? account : { state: "signed-out" }),
    checkChatGptAccount: () => check.promise });
  try {
    await f.port.refresh();
    const signing = f.port.signIn({ usePlan: true });
    await vi.waitFor(() => { assert.equal(f.port.getSnapshot().state, "signing-in"); });
    stored = true;
    const cancelling = f.port.cancelSignIn();
    await vi.waitFor(() => { assert.equal(f.port.getChecking(), true); });
    assert.notDeepEqual(f.port.getSnapshot(), account);
    check.resolve(chatGptStatusFixture(account)); await cancelling;
    assert.deepEqual(f.port.getSnapshot(), account);
    assert.equal(f.port.getChecking(), false);
    completion.resolve({ state: "completed", attemptId, account }); await signing;
  } finally { completion.resolve({ state: "completed", attemptId, account }); check.resolve(chatGptStatusFixture(account)); f.port.dispose(); }
});


it("does not replace a held Disconnect when the visible account expires", async () => {
  vi.useFakeTimers();
  const disconnected = Promise.withResolvers<Awaited<ReturnType<ChatGptAccountQueries["signOutChatGpt"]>>>();
  const reads = vi.fn(async () => chatGptStatusFixture(account));
  const signOuts = vi.fn(() => disconnected.promise);
  const f = setup({ chatGptAccount: reads, signOutChatGpt: signOuts });
  const port: ChatGptAccountPort = f.port;
  const stop = (port.subscribeForeground ?? port.subscribe)(() => undefined);
  try {
    await f.port.refresh();
    await vi.advanceTimersByTimeAsync(3_599_000);
    const command = f.port.signOut();
    await vi.advanceTimersByTimeAsync(1_000);
    assert.deepEqual(f.port.getSnapshot(), { state: "expired" });
    assert.equal(reads.mock.calls.length, 1);
    assert.equal(signOuts.mock.calls.length, 1);

    disconnected.resolve({ state: "signed-out", remoteRevocation: "confirmed" });
    assert.equal(await command, undefined);
    assert.deepEqual(f.port.getResource(), { state: "empty", account: { state: "signed-out" } });
    assert.equal(reads.mock.calls.length, 1);
    assert.equal(signOuts.mock.calls.length, 1);
  } finally {
    disconnected.resolve({ state: "signed-out", remoteRevocation: "confirmed" });
    stop();
    f.port.dispose();
    vi.useRealTimers();
  }
});

it("keeps an uncertain sign-in held through the known session deadline", async () => {
  vi.useFakeTimers();
  const reads = vi.fn(async () => chatGptStatusFixture(account));
  const starts = vi.fn<ChatGptAccountQueries["startChatGptSignIn"]>(async () => ({
    state: "uncertain", code: "CHATGPT_USAGE_UNAVAILABLE", message: ERROR_CATALOG.CHATGPT_USAGE_UNAVAILABLE.text,
  }));
  const f = setup({ chatGptAccount: reads, startChatGptSignIn: starts });
  const port: ChatGptAccountPort = f.port;
  const stop = (port.subscribeForeground ?? port.subscribe)(() => undefined);
  try {
    await f.port.refresh();
    await f.port.signIn({ usePlan: true });
    assert.deepEqual(f.port.getResource(), { state: "uncertain", code: "CHATGPT_USAGE_UNAVAILABLE", account });
    await vi.advanceTimersByTimeAsync(3_600_000);
    assert.deepEqual(f.port.getResource(), { state: "uncertain", code: "CHATGPT_USAGE_UNAVAILABLE", account: { state: "expired" } });
    await f.port.signIn({ usePlan: true });
    assert.equal(reads.mock.calls.length, 2);
    assert.equal(starts.mock.calls.length, 1);
  } finally {
    stop();
    f.port.dispose();
    vi.useRealTimers();
  }
});

it.each(["CHATGPT_USAGE_UNAVAILABLE", "CHATGPT_AUTH_UNAVAILABLE"] as const)(
  "keeps the cold status deadline when the first guarded check returns %s", async code => {
    vi.useFakeTimers();
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    let checks = 0;
    const refused = chatGptStatusFixture({ state: "unavailable", code, message: ERROR_CATALOG[code].text });
    const status = ChatGptAccountStatusSchema.parse({ ...refused, connection: { ...refused.connection, failureCode: code } });
    const connected = (hour: number) => chatGptStatusFixture({ ...account, expiresAt: `2026-10-12T${hour}:00:00.000Z` });
    const replies = [status, connected(14), { ...connected(15), connection: status.connection }, connected(15), connected(16)];
    const f = setup({ chatGptAccount: async () => chatGptStatusFixture(account),
      checkChatGptAccount: async () => ChatGptAccountStatusSchema.parse(replies[checks++]) });
    const port: ChatGptAccountPort = f.port;
    const stop = (port.subscribeForeground ?? port.subscribe)(() => undefined);
    try {
      await f.port.refresh();
      assert.deepEqual(f.port.getResource(), { state: "failed", code, account });
      await vi.advanceTimersByTimeAsync(3_600_000);
      assert.deepEqual(f.port.getSnapshot(), { state: "expired" });
      assert.equal(checks, 1);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(checks, 2);
      assert.deepEqual(f.port.getSnapshot(), { ...account, expiresAt: "2026-10-12T14:00:00.000Z" });
      await vi.advanceTimersByTimeAsync(3_600_000);
      assert.equal(checks, 3);
      assert.deepEqual(f.port.getResource(), { state: "failed", code, account: { state: "expired" } });
      await f.port.refresh();
      assert.deepEqual(f.port.getSnapshot(), connected(15).account);
      await vi.advanceTimersByTimeAsync(3_600_000);
      assert.equal(checks, 5);
      assert.deepEqual(f.port.getSnapshot(), connected(16).account);
    } finally {
      stop();
      f.port.dispose();
      vi.useRealTimers();
    }
  },
);
