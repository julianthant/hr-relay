import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { describe, it } from "vitest";

interface Request { id: string; request: Record<string, unknown> }
interface WorkflowWorker {
  install(tabId?: number): Promise<void>;
  receive(message: unknown, sender: unknown): Promise<Record<string, unknown>>;
  next(): Promise<Request | null>;
  assertContext(id: string): Promise<void>;
  reply(id: string, result: unknown): Promise<void>;
  stop(): void;
}
const { createWorkflowWorker } = await import(pathToFileURL(resolve("fast-duo/src/workflow-background.js")).href) as {
  createWorkflowWorker(this: void, api: unknown): WorkflowWorker;
};
const origin = "https://test.duosecurity.com";
const sender = { id: "owned", url: `${origin}/login`, origin, tab: { id: 7 }, frameId: 0,
  documentId: "a".repeat(32), documentLifecycle: "active" };
const sign = () => ({ type: "DUO_AUTOPILOT_SIGN", request: { requestId: randomUUID(), rpId: "duosecurity.com", origin,
  challenge: "AQID", allowCredentials: ["BAUG"] } });
function world() {
  const observation = { url: sender.url, origin, documentActive: true, accountRevision: 0, accountNames: ["alex"] };
  const nativeFrame = { url: sender.url, documentId: sender.documentId, documentLifecycle: "active" };
  let topUrl = sender.url;
  let afterObservation: (() => void) | undefined;
  const reloads: number[] = [];
  let reloadFailure: Error | undefined;
  const worker = createWorkflowWorker({ runtime: { id: "owned" },
    get storage() { throw new Error("Workflow must never touch storage"); },
    tabs: { get: async (id: number) => ({ id, url: topUrl }), sendMessage: async () => { const value = structuredClone(observation); afterObservation?.(); return value; },
      reload: async (id: number) => { reloads.push(id); if (reloadFailure !== undefined) throw reloadFailure; } },
    webNavigation: { getFrame: async () => ({ ...nativeFrame }) },
  });
  return { worker, observation, nativeFrame, reloads, failReload: (error?: Error) => { reloadFailure = error; }, top: (url: string) => { topUrl = url; },
    onObservation: (change: () => void) => { afterObservation = change; } };
}

describe("credential-free workflow broker", () => {
  it("installs without storage and forwards only public ceremony data, selecting no browser credential", async () => {
    const w = world(); await w.worker.install();
    const message = sign();
    const result = w.worker.receive(message, sender);
    const request = await w.worker.next(); assert.ok(request);
    assert.deepEqual(request.request, { ...message.request, accountNames: ["alex"] });
    assert.equal(/credentialId|privateKey|signCount|highWater/.test(JSON.stringify(request)), false);
    await w.worker.reply(request.id, { ok: true, value: { ok: true, signature: "public-assertion" } });
    assert.deepEqual(await result, { ok: true, signature: "public-assertion" });
    w.worker.stop();
  });

  it("refuses a sign request that arrives before the ceremony and has Duo retry it inside the installed scope", async () => {
    const w = world();
    await assert.rejects(w.worker.receive(sign(), sender), /DUO_SESSION_UNAVAILABLE/u);
    await assert.rejects(w.worker.receive(sign(), { ...sender, url: "https://evil.invalid/" }), /DUO_REQUEST_REFUSED/u);
    assert.deepEqual(w.reloads, [], "nothing retries before the scope opens");
    await w.worker.install(sender.tab.id);
    assert.deepEqual(w.reloads, [sender.tab.id], "installing reloads the Duo tab once so Duo asks again");
    const retried = w.worker.receive(sign(), sender);
    const request = await w.worker.next(); assert.ok(request);
    await w.worker.reply(request.id, { ok: true, value: { ok: true, signature: "public-assertion" } });
    assert.deepEqual(await retried, { ok: true, signature: "public-assertion" });
    w.worker.stop();
  });

  it("retries only the installed ceremony's tab", async () => {
    const w = world();
    await assert.rejects(w.worker.receive(sign(), { ...sender, tab: { id: 9 } }));
    await w.worker.install(sender.tab.id);
    assert.deepEqual(w.reloads, []);
    w.worker.stop();
  });

  it("still retries a new Duo-first tab after more than twenty early tabs closed without a ceremony", async () => {
    const w = world();
    for (let id = 100; id <= 120; id += 1) await assert.rejects(w.worker.receive(sign(), { ...sender, tab: { id } }), /DUO_SESSION_UNAVAILABLE/u);
    await w.worker.install(120);
    assert.deepEqual(w.reloads, [120], "the newest landing keeps its retry record");
    w.worker.stop();
  });

  it("keeps a second system's early request while the first holds the ceremony and retries it in its own scope", async () => {
    const w = world(), second = { ...sender, tab: { id: 9 } };
    await w.worker.install(sender.tab.id);
    await assert.rejects(w.worker.receive(sign(), second), /DUO_SESSION_UNAVAILABLE/u);
    w.worker.stop();
    assert.deepEqual(w.reloads, []);
    await w.worker.install(second.tab.id);
    assert.deepEqual(w.reloads, [second.tab.id], "only the second system's tab retries, inside its own ceremony");
    const retried = w.worker.receive(sign(), second);
    const request = await w.worker.next(); assert.ok(request);
    await w.worker.reply(request.id, { ok: true, value: { ok: true, signature: "second" } });
    assert.deepEqual(await retried, { ok: true, signature: "second" });
    w.worker.stop();
  });

  it("revokes a ceremony whose retry fails during installation and keeps the retry for the next one", async () => {
    const w = world();
    await assert.rejects(w.worker.receive(sign(), sender), /DUO_SESSION_UNAVAILABLE/u);
    w.failReload(new Error("tab gone"));
    await assert.rejects(w.worker.install(sender.tab.id), /tab gone/u);
    await assert.rejects(w.worker.receive({ type: "DUO_SETTINGS" }, sender), /DUO_SESSION_UNAVAILABLE/u, "the failed ceremony is revoked");
    w.failReload();
    await w.worker.install(sender.tab.id);
    assert.deepEqual(w.reloads, [sender.tab.id, sender.tab.id], "the next ceremony retries the same tab");
    w.worker.stop();
  });

  it("refuses unavailable, foreign, inactive or malformed senders and enrollment", async () => {
    const w = world(); await assert.rejects(w.worker.receive(sign(), sender)); await w.worker.install();
    for (const changed of [{ id: "foreign" }, { url: "https://evil.invalid/" }, { url: "https://test.duosecurity.com:444/login" },
      { frameId: -1 }, { documentLifecycle: "cached" }, { documentId: "short" }, { tab: { id: -1 } }]) {
      await assert.rejects(w.worker.receive(sign(), { ...sender, ...changed }));
    }
    await assert.rejects(w.worker.receive({ type: "DUO_AUTOPILOT_ENROLL" }, sender));
    await assert.rejects(w.worker.receive({ ...sign(), request: { ...sign().request, origin: "https://evil.invalid" } }, sender));
    assert.throws(() => w.worker.install(), /ALREADY_INSTALLED/u); w.worker.stop();
  });

  it("preserves the complete stable account snapshot independently of page-supplied usernames", async () => {
    for (const names of [["invalid name"]]) {
      const w = world(); await w.worker.install(); w.observation.accountNames = names;
      await assert.rejects(w.worker.receive(sign(), sender)); w.worker.stop();
    }
    const w = world(); await w.worker.install();
    const result = w.worker.receive({ ...sign(), usernames: ["forged"] }, sender);
    const request = await w.worker.next(); assert.ok(request);
    assert.deepEqual(request.request.accountNames, ["alex"]);
    await w.worker.reply(request.id, { ok: true, value: { passThrough: true } });
    assert.deepEqual(await result, { passThrough: true }); w.worker.stop();
  });

  it("rejects final document, URL, lifecycle, account and account-revision drift", async () => {
    for (const mutate of [(w: ReturnType<typeof world>) => { w.observation.accountNames = ["other"]; },
      (w: ReturnType<typeof world>) => { w.observation.accountNames = ["alex", "alex@other.example.org"]; },
      (w: ReturnType<typeof world>) => { w.observation.accountRevision++; },
      (w: ReturnType<typeof world>) => { w.nativeFrame.documentId = "b".repeat(32); },
      (w: ReturnType<typeof world>) => { w.nativeFrame.documentLifecycle = "cached"; },
      (w: ReturnType<typeof world>) => { w.top(`${origin}/changed`); },
      (w: ReturnType<typeof world>) => { w.observation.documentActive = false; }]) {
      const w = world(); await w.worker.install();
      const result = w.worker.receive(sign(), sender); const rejected = assert.rejects(result);
      const request = await w.worker.next(); assert.ok(request); mutate(w);
      await assert.rejects(w.worker.reply(request.id, { ok: true, value: { signature: "late" } }));
      await rejected; w.worker.stop();
    }
  });

  it("drains pending requests and rejects cancellations and late replies without storage cleanup", async () => {
    const w = world(); await w.worker.install(); const message = sign();
    const result = w.worker.receive(message, sender); const rejected = assert.rejects(result);
    const request = await w.worker.next(); assert.ok(request);
    await w.worker.receive({ type: "DUO_WORKFLOW_ABORT", requestId: message.request.requestId }, sender);
    await rejected;
    await assert.rejects(w.worker.reply(request.id, { ok: true, value: { signature: "late" } }));
    const next = w.worker.next(); w.worker.stop(); assert.equal(await next, null);
    await assert.rejects(w.worker.receive(sign(), sender));
  });

  it("admits settings and signature requests only from the leased tab", async () => {
    const w = world(), otherTab = { ...sender, tab: { id: 8 } };
    await w.worker.install(sender.tab.id);
    await assert.rejects(w.worker.receive({ type: "DUO_SETTINGS" }, otherTab), /DUO_REQUEST_REFUSED/u);
    await assert.rejects(w.worker.receive(sign(), otherTab), /DUO_SESSION_UNAVAILABLE/u, "another tab's sign request waits for its own ceremony");
    assert.deepEqual(await w.worker.receive({ type: "DUO_SETTINGS" }, sender), { enabled: true, trustClick: true, toast: true });
    w.worker.stop();
  });

  it("cannot resume a revoked request when another tab opens a new ceremony", async () => {
    const w = world(), otherTab = { ...sender, tab: { id: 8 } };
    await w.worker.install(sender.tab.id);
    const previous = sign(), revoked = assert.rejects(w.worker.receive(previous, sender), /DUO_REQUEST_REVOKED/u);
    const first = await w.worker.next(); assert.ok(first);
    w.worker.stop();
    await revoked;

    await w.worker.install(otherTab.tab.id);
    await assert.rejects(w.worker.reply(first.id, { ok: true, value: { signature: "late" } }), /DUO_REQUEST_REVOKED/u);
    await assert.rejects(w.worker.receive(previous, sender), /DUO_SESSION_UNAVAILABLE/u);
    const next = sign(), result = w.worker.receive(next, otherTab);
    const second = await w.worker.next(); assert.ok(second);
    assert.notEqual(first.id, second.id);
    assert.equal(second.request.requestId, next.request.requestId);
    await w.worker.reply(second.id, { ok: true, value: { ok: true, signature: "new" } });
    assert.deepEqual(await result, { ok: true, signature: "new" });
    w.worker.stop();
  });

  it("refuses an observation started before revocation even when the same tab reopens", async () => {
    const w = world();
    await w.worker.install(sender.tab.id);
    w.onObservation(() => {
      w.onObservation(() => {});
      w.worker.stop();
      void w.worker.install(sender.tab.id);
    });
    await assert.rejects(w.worker.receive({ type: "DUO_SETTINGS" }, sender), /DUO_SESSION_UNAVAILABLE/u);
    assert.deepEqual(await w.worker.receive({ type: "DUO_SETTINGS" }, sender), { enabled: true, trustClick: true, toast: true });
    w.worker.stop();
  });

  it("supports a legitimate Duo child frame without treating the parent URL as its origin", async () => {
    const w = world(); await w.worker.install(); w.top("https://sso.example.invalid/login");
    const result = w.worker.receive(sign(), { ...sender, frameId: 2 });
    const request = await w.worker.next(); assert.ok(request);
    await w.worker.reply(request.id, { ok: true, value: { passThrough: true } });
    assert.deepEqual(await result, { passThrough: true }); w.worker.stop();
  });

  it("refuses an observation which changes during the native sender checks", async () => {
    const w = world(); await w.worker.install(); w.onObservation(() => { w.observation.accountRevision++; });
    await assert.rejects(w.worker.receive(sign(), sender)); w.worker.stop();
  });
});

it("accepts empty and short/email alias snapshots for exact IDs and settings without preselecting credentials", async () => {
  for (const names of [[], ["alex", "alex@other.example.org"]]) {
    const w = world(); await w.worker.install(); w.observation.accountNames = names;
    assert.deepEqual(await w.worker.receive({ type: "DUO_SETTINGS" }, sender), { enabled: true, trustClick: true, toast: true });
    const result = w.worker.receive(sign(), sender);
    const request = await w.worker.next(); assert.ok(request);
    assert.deepEqual(request.request.accountNames, names);
    await w.worker.reply(request.id, { ok: true, value: { passThrough: true } }); await result; w.worker.stop();
  }
});
