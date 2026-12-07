import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ConnectOverCDPTransport } from "playwright";
import { it } from "vitest";
import { z } from "zod";
import { createSharedCdpPipe } from "../../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { createParentLoginMutex } from "../../../../src/backend/runtime/browser/parent-login-mutex.js";
import { createWorkflowBrowserClient } from "../../../../src/backend/runtime/browser/workflow-browser-client.js";
import { BrowserHostResponse, type BrowserHostOperation } from "../../../../src/backend/runtime/browser/workflow-browser-messages.js";
import { closingSharedBrowser, connectWorkflowBrowserChild, serveWorkflowBrowser, type WorkflowBrowserChromium } from "../../../../src/backend/runtime/browser/workflow-browser-server.js";
import { createIpcRouter, type IpcEndpoint } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { FingerprintSchema, PositiveIntSchema, type BrowserSystemId } from "../../../../src/rules/identity/ids.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import type { DuoCeremonyScope } from "../../../../src/backend/runtime/browser/workflow-duo-provider.js";
import { DuoCeremonyLeaseRecordSchema, type DuoCeremonyLeaseRecord } from "../../../../src/rules/sessions/duo-ceremony-lease.js";

const PROFILE = "/relay/profile/workflow-host";
const OVERFLOW_PROFILE = "/relay/profile/workflow-host-ucpath";
const SESSION = `synthetic-session-${randomUUID()}`;
const FINGERPRINT = FingerprintSchema.parse("a".repeat(64));
type FakeTab = { profileDirectory: string; closed: boolean; isClosed(): boolean; close(): Promise<void> };
function fakeTab(profileDirectory: string): FakeTab {
  const tab: FakeTab = { profileDirectory, closed: false, isClosed: () => tab.closed, close: async () => { tab.closed = true; } };
  return tab;
}
const open = (system: "onbase" | "crm" | "ucpath"): BrowserHostOperation => ({ type: "open", system, browserMode: "headless", fingerprint: FINGERPRINT, profileDirectory: PROFILE });
const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });
const settleAll = async () => { for (let turn = 0; turn < 10; turn++) await settle(); };

function fakeHost(sessionAcquireMs?: number, defaultWorkers = 1) {
  const clock = manualClock(new Date("2026-12-05T12:00:00.000Z"));
  const deadlines = new Set<{ at: number; run(): void }>(), faults: unknown[] = [];
  const launches: { profileDirectory: string; closed: boolean; crash(): void }[] = [];
  const discarded: string[] = [];
  const attachments: { tab: FakeTab; closed: boolean; disconnected(): void }[] = [];
  const duo: { scope: DuoCeremonyScope; stops: number }[] = [];
  const resolved = resolveConfigWithProvenance({}, hostConfigFacts({}), clock).config;
  const config = { ...resolved, timeouts: { ...resolved.timeouts, sessionAcquireMs: sessionAcquireMs ?? resolved.timeouts.sessionAcquireMs } };
  const control: { attachCalls: number; attach?: () => Promise<void>; closeTab(tab: FakeTab): Promise<void>; scope: ReadonlySet<BrowserSystemId>; closeBrowser?: () => Promise<void>;
    detach: "detached" | "browser-lost"; identity: string | undefined; lease: DuoCeremonyLeaseRecord | undefined; install?: () => Promise<void>; stopDuo?: () => Promise<void>; clearDuo?: () => Promise<void>; discardProfile?: () => Promise<void>; discards: number } = {
    attachCalls: 0, async closeTab(tab) { await tab.close(); }, scope: new Set(["crm", "onbase", "ucpath"]), detach: "detached", identity: "claim-one", lease: undefined, discards: 0 };
  const chrome: WorkflowBrowserChromium<FakeTab> = {
    profileDirectory: profile => profile === "shared" ? PROFILE : OVERFLOW_PROFILE,
    signIn: () => "sign-in-one",
    async launch(_mode, _config, profile: "shared" | "ucpath-overflow" = "shared") {
      const profileDirectory = profile === "shared" ? PROFILE : OVERFLOW_PROFILE;
      let lost: () => void = () => undefined;
      const browser = { profileDirectory, closed: false, crash() { lost(); } };
      launches.push(browser);
      return { openTab: async () => fakeTab(profileDirectory), async clearDuoState() { await control.clearDuo?.(); },
        async close() { await control.closeBrowser?.(); browser.closed = true; }, onDisconnect(callback) { lost = callback; } };
    },
    async attach(tab, input) {
      control.attachCalls++;
      await control.attach?.();
      const entry = { tab, closed: false, disconnected: input.disconnected };
      attachments.push(entry);
      return { revision: 1, send() {}, async close() { entry.closed = true; return control.detach; } };
    },
    async startDuo(_tab, _config, scope) {
      const entry = { scope, stops: 0 };
      duo.push(entry);
      await control.install?.();
      return { async stop() { entry.stops++; await control.stopDuo?.(); } };
    },
    async discard(profile: "shared" | "ucpath-overflow" = "shared") {
      control.discards++;
      await control.discardProfile?.();
      discarded.push(profile === "shared" ? PROFILE : OVERFLOW_PROFILE);
    },
    async closeTab(tab, closeMain) { if (closeMain) await control.closeTab(tab); },
  };
  const scheduler = { schedule(at: number, run: () => void) { const entry = { at, run }; deadlines.add(entry); return { cancel() { deadlines.delete(entry); } }; } };
  const server = serveWorkflowBrowser({ chrome, admission: { assertProfileRuntime() {} }, acquireLogin: createParentLoginMutex(),
    config: { browser: { closeProofMs: 1_000 }, timeouts: { sessionAcquireMs: 5_000 }, concurrency: { defaultWorkers } }, clock, scheduler,
    leases: { get: () => control.lease }, duo: { identity: () => FINGERPRINT }, onFault: error => { faults.push(error); },
    authorize(workerId, system) {
      if (!["worker-one", "worker-two", "worker-three"].includes(workerId) || control.identity === undefined || (system !== undefined && !control.scope.has(system))) throw new Error("Shared browser effect is outside the worker's authority");
      return { config, identity: control.identity };
    } });
  const expire = (ms: number) => {
    clock.advanceMonotonic(ms);
    for (const deadline of [...deadlines]) if (deadline.at <= clock.monotonicMs()) { deadlines.delete(deadline); deadline.run(); }
  };
  return { server, control, launches, attachments, discarded, duo, faults, expire, scheduler, clock, navigationMs: config.timeouts.navigationMs };
}

function workerPipe(server: ReturnType<typeof fakeHost>["server"], workerId = "worker-one") {
  const listeners = { parent: new Set<(message: unknown, handle: unknown) => void>(), child: new Set<(message: unknown, handle: unknown) => void>() };
  const endpoint = (side: keyof typeof listeners): IpcEndpoint => ({
    on: (_event, listener) => listeners[side].add(listener), off: (_event, listener) => listeners[side].delete(listener), disconnect() {} });
  const deliver = (side: keyof typeof listeners, value: unknown) => {
    const frame: unknown = JSON.parse(JSON.stringify(value));
    setImmediate(() => { for (const listener of listeners[side]) listener(frame, undefined); });
  };
  const closeListeners: (() => void)[] = [], failures: unknown[] = [], responses: BrowserHostResponse[] = [];
  const child = { connected: true, send(message: BrowserHostResponse, callback: (error: Error | null) => void) { deliver("child", message); callback(null); return true; },
    once(_event: "close", listener: () => void) { closeListeners.push(listener); } };
  const release = connectWorkflowBrowserChild(server, child, workerId,
    { router: createIpcRouter(endpoint("parent"), error => { failures.push(error); }), fail: error => { failures.push(error); } });
  const workerRouter = createIpcRouter(endpoint("child"), error => { failures.push(error); });
  return {
    release, failures, responses,
    raw() { workerRouter.register("workflow-browser-", message => { responses.push(BrowserHostResponse.parse(message)); }); },
    client(lost: () => void) {
      const client = createWorkflowBrowserClient();
      client.bind(workerRouter, request => { deliver("parent", request); }, { browserLost: lost, fault: error => { failures.push(error); } });
      return client;
    },
    async request(operation: BrowserHostOperation) {
      const id = randomUUID();
      deliver("parent", { kind: "workflow-browser-request", id, operation });
      for (let turn = 0; turn < 50; turn++) {
        await settle();
        const response = responses.find(entry => entry.kind !== "workflow-browser-waiting" && "id" in entry && entry.id === id);
        if (response !== undefined) return response;
      }
      throw new Error("no shared browser response");
    },
    kill() { child.connected = false; for (const listener of closeListeners) listener(); },
  };
}

it.each([
  { holder: "crm", waiter: "onbase", outcome: "workflow-browser-done" },
  { holder: "onbase", waiter: "crm", outcome: "workflow-browser-done" },
  { holder: "crm", waiter: "onbase", outcome: "workflow-browser-refused" },
] as const)("holds $holder sign-in in the parent while $waiter waits ($outcome)", async ({ holder, waiter, outcome }) => {
  const { server, control } = fakeHost(), first = workerPipe(server), second = workerPipe(server, "worker-two");
  first.raw();
  second.raw();
  try {
    const firstTab = await first.request(open(holder)), nextTab = await second.request(open(waiter));
    assert.ok(firstTab.kind === "workflow-browser-response" && nextTab.kind === "workflow-browser-response");
    const held = await first.request({ type: "acquire-login", attachment: firstTab.id });
    assert.equal(held.kind, "workflow-browser-done");

    let granted = false;
    const waiting = second.request({ type: "acquire-login", attachment: nextTab.id }).then(receipt => { granted = true; return receipt; });
    await settleAll();
    assert.equal(granted, false);
    if (outcome === "workflow-browser-refused") control.identity = "claim-two";
    assert.equal((await first.request({ type: "release-login", login: held.id })).kind, "workflow-browser-done");
    assert.equal((await waiting).kind, outcome);
    if (outcome === "workflow-browser-refused") {
      assert.equal((await second.request({ type: "release", attachment: nextTab.id, closeTab: true })).kind, "workflow-browser-done");
      const currentTab = await second.request(open(waiter));
      assert.ok(currentTab.kind === "workflow-browser-response");
      assert.equal((await second.request({ type: "acquire-login", attachment: currentTab.id })).kind, "workflow-browser-done");
    }
  } finally {
    await server.close();
  }
});

it("holds a killed OnBase worker's exit settlement until its tab detaches and closes", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  const opened = await worker.request(open("onbase"));
  assert.ok(opened.kind === "workflow-browser-response");
  assert.equal((await worker.request({ type: "acquire-login", attachment: opened.id })).kind, "workflow-browser-done");
  const next = workerPipe(host.server, "worker-two");
  next.raw();
  const nextTab = await next.request(open("crm"));
  assert.ok(nextTab.kind === "workflow-browser-response");
  let granted = false;
  const waiting = next.request({ type: "acquire-login", attachment: nextTab.id }).then(receipt => { granted = true; return receipt; });
  const detach = Promise.withResolvers<void>();
  host.control.closeTab = async tab => { await detach.promise; await tab.close(); };
  worker.kill();
  let settled = false;
  const released = worker.release().then(() => { settled = true; });
  await settleAll();
  assert.equal(settled, false, "exit settlement waits for the delayed detachment");
  assert.equal(granted, false, "the next sign-in waits for native tab closure");
  detach.resolve();
  await released;
  assert.equal(host.attachments[0]?.closed, true, "the worker's CDP attachment is detached");
  assert.equal(host.attachments[0]?.tab.closed, true, "the exclusive OnBase tab is closed");
  assert.equal((await waiting).kind, "workflow-browser-done");
  await host.server.close();
  assert.equal(host.launches[0]?.closed, true);
});

it("rejects a killed OnBase worker's exit settlement when its tab detachment fails", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  host.control.closeTab = async () => { throw new Error("synthetic detachment failure"); };
  worker.kill();
  await assert.rejects(worker.release(), BrowserSessionClosureUnprovedError);
  assert.ok(host.faults.some(fault => fault instanceof BrowserSessionClosureUnprovedError), "the unproved closure is reported");
  await assert.rejects(host.server.close(), BrowserSessionClosureUnprovedError);
  assert.equal(host.launches[0]?.closed, true, "shutdown still reaches the native browser close");
});

it("cancels a stalled attachment through the client and closes the connection that arrives late", async () => {
  const host = fakeHost(), worker = workerPipe(host.server), stalled = Promise.withResolvers<void>();
  host.control.attach = () => stalled.promise;
  const client = worker.client(() => undefined), abort = new AbortController();
  const opening = client.open({ system: "crm", fingerprint: FINGERPRINT, browserMode: "headless", profileDirectory: PROFILE, signal: abort.signal, timeoutMs: 1_000 });
  while (host.control.attachCalls === 0) await settle();
  abort.abort();
  await assert.rejects(opening, /cancelled/u);
  stalled.resolve();
  await settleAll();
  assert.equal(host.attachments[0]?.closed, true, "the late attachment is closed");
  assert.equal(host.attachments[0]?.tab.closed, true, "the refused tab is closed");
  await host.server.close();
});

it("refuses a stalled attachment at the acquire deadline", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  host.control.attach = () => new Promise(() => {});
  const client = worker.client(() => undefined);
  const opening = client.open({ system: "crm", fingerprint: FINGERPRINT, browserMode: "headless", profileDirectory: PROFILE,
    signal: new AbortController().signal, timeoutMs: 1_000 });
  while (host.control.attachCalls === 0) await settle();
  host.expire(5_000);
  await assert.rejects(opening, /unavailable/u);
  await host.server.close();
  assert.equal(host.launches[0]?.closed, true);
});

it("reaches the native browser close when shutdown meets a stalled attachment", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  host.control.attach = () => new Promise(() => {});
  const opening = worker.client(() => undefined).open({ system: "crm", fingerprint: FINGERPRINT, browserMode: "headless", profileDirectory: PROFILE,
    signal: new AbortController().signal, timeoutMs: 1_000 });
  void opening.catch(() => undefined);
  while (host.control.attachCalls === 0) await settle();
  await host.server.close();
  assert.equal(host.launches[0]?.closed, true);
});

it("reports a Chromium crash to the attached worker and relaunches for the next claim", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  const opened = await worker.request(open("crm"));
  assert.ok(opened.kind === "workflow-browser-response");
  host.attachments[0]?.disconnected();
  host.launches[0]?.crash();
  await settleAll();
  assert.ok(worker.responses.some(response => response.kind === "workflow-browser-disconnected" && response.attachment === opened.id),
    "the worker learns its browser was lost and stops through crash recovery");
  assert.equal((await worker.request({ type: "release", attachment: opened.id, closeTab: true })).kind, "workflow-browser-done");
  assert.equal((await worker.request(open("crm"))).kind, "workflow-browser-response");
  assert.equal(host.launches.length, 2, "the next claim relaunches the host browser");
  await host.server.close();
});

it("refuses a tab outside the worker's admitted scope before any browser effect", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.scope = new Set(["onbase"]);
  const refused = await worker.request(open("crm"));
  assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "unavailable");
  assert.equal(host.launches.length, 0, "no Chromium launches for a refused system");
  assert.equal(host.control.attachCalls, 0);
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  await host.server.close();
});

it("closes a warm shared browser when the drained pool settles, so profile closure sees no open launch", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  const opened = await worker.request(open("crm"));
  assert.ok(opened.kind === "workflow-browser-response");
  assert.equal((await worker.request({ type: "release", attachment: opened.id, closeTab: false })).kind, "workflow-browser-done");
  assert.equal(host.launches[0]?.closed, false, "the released tab keeps the host warm");
  assert.deepEqual(await closingSharedBrowser({ stopAll: async () => [] }, host.server).stopAll("shutdown"), []);
  assert.equal(host.launches[0]?.closed, true);
});

it("still closes the shared browser when worker handoff fails and reports both failures", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  assert.equal((await worker.request(open("crm"))).kind, "workflow-browser-response");
  const handoff = new Error("worker handoff rejected"), closure = new Error("native closure unproved");
  host.control.closeBrowser = () => Promise.reject(closure);
  const failed = await closingSharedBrowser({ stopAll: () => Promise.reject(handoff) }, host.server).stopAll("logout").then(() => undefined, (error: unknown) => error);
  assert.ok(failed instanceof AggregateError);
  assert.deepEqual(failed.errors, [handoff, closure]);
  const alone = fakeHost();
  await assert.rejects(closingSharedBrowser({ stopAll: () => Promise.reject(handoff) }, alone.server).stopAll("shutdown"), error => error === handoff);
});

it("settles a worker's exit on the native close proof when Chromium dies under its tab detachment, and holds it when that proof fails", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  host.control.detach = "browser-lost";
  host.control.closeTab = async () => { throw new Error("a lost Chromium closes no tab"); };
  worker.kill();
  await worker.release();
  assert.equal(host.launches[0]?.closed, true, "the lost generation proved its native closure");
  assert.deepEqual(host.faults, []);
  await host.server.close();
  const unproved = fakeHost(), held = workerPipe(unproved.server);
  held.raw();
  assert.equal((await held.request(open("onbase"))).kind, "workflow-browser-response");
  unproved.control.detach = "browser-lost";
  unproved.control.closeBrowser = () => Promise.reject(new Error("native closure unproved"));
  held.kill();
  await assert.rejects(held.release(), BrowserSessionClosureUnprovedError);
});

it("reports a pipe that closes under a pending detachment as a lost browser and withholds page data from the dashboard's own session", async () => {
  const sent: { id: number; method: string }[] = [], received: object[] = [];
  const upstream: ConnectOverCDPTransport = { send: message => { sent.push(z.object({ id: z.number(), method: z.string() }).parse(message)); }, close() {} };
  const pipe = createSharedCdpPipe(upstream);
  pipe.host.onmessage = message => { received.push(message); };
  const attaching = pipe.attach({ targetId: "tab", cookieHost: () => "leased.example", deliver() {}, disconnected() {} });
  upstream.onmessage?.({ id: sent[0]?.id, result: { sessionId: "root" } });
  const closing = (await attaching).close();
  await settleAll();
  assert.equal(sent.at(-1)?.method, "Target.detachFromTarget");
  upstream.onclose?.("Chromium exited");
  assert.equal(await closing, "browser-lost");
  const navigated = { method: "Page.frameNavigated", sessionId: "host-page", params: { frame: { id: "main" } } };
  const native: ConnectOverCDPTransport = { send() {}, close() {} };
  createSharedCdpPipe(native).host.onmessage = message => { received.push(message); };
  for (const method of ["Network.requestWillBeSentExtraInfo", "Network.responseReceivedExtraInfo", "Fetch.requestPaused", "Runtime.consoleAPICalled", "Log.entryAdded"]) {
    native.onmessage?.({ method, sessionId: "host-page", params: { headers: { cookie: SESSION } } });
  }
  native.onmessage?.(navigated);
  assert.deepEqual(received, [navigated]);
});

const GENERATION = PositiveIntSchema.parse(1);
const lease = (): DuoCeremonyLeaseRecord => DuoCeremonyLeaseRecordSchema.parse({ credentialKey: FINGERPRINT, generation: 1, holder: { workerId: "worker-one", system: "crm" },
  state: "held", acquiredAt: "2026-12-05T12:00:00.000Z", expiresAt: "2026-12-05T12:10:00.000Z", version: 1, createdAt: "2026-12-05T12:00:00.000Z", updatedAt: "2026-12-05T12:00:00.000Z" });

it("signs nothing until the worker admits the Duo landing", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.lease = lease();
  const opened = await worker.request(open("crm"));
  assert.ok(opened.kind === "workflow-browser-response");
  assert.equal((await worker.request({ type: "admit-duo", attachment: opened.id })).kind, "workflow-browser-refused", "no ceremony is open yet");
  assert.equal((await worker.request({ type: "start-duo", attachment: opened.id, generation: GENERATION })).kind, "workflow-browser-refused");
  assert.equal((await worker.request({ type: "acquire-login", attachment: opened.id })).kind, "workflow-browser-done");
  assert.equal((await worker.request({ type: "start-duo", attachment: opened.id, generation: GENERATION })).kind, "workflow-browser-done");
  const scope = host.duo[0]?.scope;
  assert.ok(scope?.admitted);
  let admitted = false;
  void scope.admitted.then(() => { admitted = true; });
  scope.assertOwner();
  assert.throws(() => { scope.assertSigningScope(); }, /not admitted/u);
  await settleAll();
  assert.equal(admitted, false, "the broker keeps requests queued");
  assert.equal((await worker.request({ type: "admit-duo", attachment: opened.id })).kind, "workflow-browser-done");
  scope.assertSigningScope();
  assert.equal(admitted, true);
  await host.server.close();
  assert.equal(host.duo[0]?.stops, 1);
});

it("abandons a stalled Duo installation at its deadline and revokes one whose lease left right after it installed", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.lease = lease();
  const opened = await worker.request(open("crm"));
  assert.ok(opened.kind === "workflow-browser-response");
  assert.equal((await worker.request({ type: "acquire-login", attachment: opened.id })).kind, "workflow-browser-done");
  host.control.install = () => new Promise(() => {});
  const stalled = worker.request({ type: "start-duo", attachment: opened.id, generation: GENERATION });
  while (host.duo.length === 0) await settle();
  host.expire(host.navigationMs);
  assert.equal((await stalled).kind, "workflow-browser-refused");
  assert.equal(host.duo[0]?.scope.signal?.aborted, true, "the abandoned installation is told to revoke itself");
  host.control.install = async () => { host.control.lease = undefined; };
  assert.equal((await worker.request({ type: "start-duo", attachment: opened.id, generation: GENERATION })).kind, "workflow-browser-refused");
  await settleAll();
  assert.equal(host.duo[1]?.stops, 1, "the installed broker is stopped");
  host.control.install = () => new Promise(() => {});
  host.control.lease = lease();
  void worker.request({ type: "start-duo", attachment: opened.id, generation: GENERATION }).catch(() => undefined);
  while (host.duo.length < 3) await settle();
  worker.kill();
  await worker.release();
  await host.server.close();
  assert.equal(host.launches[0]?.closed, true, "a stalled installation does not block native teardown");
});

it("refuses a tab whose claim changed during the wait and a profile discard without a claim or admitted control", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  const first = await worker.request(open("crm"));
  assert.ok(first.kind === "workflow-browser-response");
  const closing = Promise.withResolvers<void>();
  host.control.closeBrowser = () => closing.promise;
  host.launches[0]?.crash();
  const waiting = worker.request(open("crm"));
  await settleAll();
  host.control.identity = "claim-two";
  closing.resolve();
  assert.equal((await waiting).kind, "workflow-browser-refused", "the tab was granted to a claim that no longer holds");
  assert.equal(host.control.attachCalls, 1, "the stale claim never attaches");
  host.control.identity = undefined;
  assert.equal((await worker.request({ type: "discard", profileDirectory: PROFILE, system: "crm" })).kind, "workflow-browser-refused");
  assert.equal(host.control.discards, 0);
  host.control.identity = "claim-two";
  const discarded = await worker.request({ type: "discard", profileDirectory: PROFILE, system: "crm" });
  assert.ok(discarded.kind === "workflow-browser-profile-discarded");
  assert.equal(discarded.profileDirectory, PROFILE);
  assert.equal(host.control.discards, 1);
  await host.server.close();
});

it("refuses a hung Duo broker stop as unproved at the close-proof deadline", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.lease = lease();
  const opened = await worker.request(open("crm"));
  assert.ok(opened.kind === "workflow-browser-response");
  assert.equal((await worker.request({ type: "acquire-login", attachment: opened.id })).kind, "workflow-browser-done");
  assert.equal((await worker.request({ type: "start-duo", attachment: opened.id, generation: GENERATION })).kind, "workflow-browser-done");
  host.control.stopDuo = () => new Promise(() => {});
  const stopping = worker.request({ type: "stop-duo", attachment: opened.id });
  while (host.duo[0]?.stops === 0) await settle();
  host.expire(1_000);
  const refused = await stopping;
  assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "closing-unproved");
});

it("renews the second UCPath acquisition deadline while a one-worker limit keeps it queued", async () => {
  const host = fakeHost(1_000), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  first.raw();
  const held = await first.request(open("ucpath"));
  assert.ok(held.kind === "workflow-browser-response");
  const acquisition = new AbortController();
  const arm = () => host.scheduler.schedule(host.clock.monotonicMs() + 1_000, () => { acquisition.abort(new Error("acquisition deadline")); });
  let deadline = arm();
  const opening = second.client(() => undefined).open({ system: "ucpath", fingerprint: FINGERPRINT, browserMode: "headless", profileDirectory: PROFILE,
    signal: acquisition.signal, timeoutMs: 1_000, waiting: () => { deadline.cancel(); deadline = arm(); } });
  for (let step = 0; step < 24; step++) { await settleAll(); host.expire(250); }
  assert.equal(acquisition.signal.aborted, false, "six seconds of waiting never reached the one-second deadline");
  assert.equal(host.control.attachCalls, 1);
  assert.equal((await first.request({ type: "release", attachment: held.id, closeTab: false })).kind, "workflow-browser-done");
  while (host.control.attachCalls < 2) await settle();
  deadline.cancel();
  void opening.catch(() => undefined);
});

it("opens a second UCPath profile on demand and closes it after five idle minutes while the shared browser stays open", async () => {
  const host = fakeHost(undefined, 2), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  first.raw();
  second.raw();
  try {
    const held = await first.request(open("ucpath"));
    assert.ok(held.kind === "workflow-browser-response");
    assert.equal(held.profileDirectory, PROFILE);
    assert.equal((await second.request(open("crm"))).kind, "workflow-browser-response");
    assert.deepEqual(host.launches.map(browser => browser.profileDirectory), [PROFILE]);
    const overflow = await second.request(open("ucpath"));
    assert.ok(overflow.kind === "workflow-browser-response");
    assert.equal(overflow.profileDirectory, OVERFLOW_PROFILE);
    assert.deepEqual(host.attachments.map(entry => entry.tab.profileDirectory), [PROFILE, PROFILE, OVERFLOW_PROFILE]);
    assert.equal((await second.request({ type: "release", attachment: overflow.id, closeTab: false })).kind, "workflow-browser-done");
    host.expire(299_999);
    await settleAll();
    assert.deepEqual(host.launches.map(browser => browser.closed), [false, false]);
    host.expire(60_001);
    await settleAll();
    assert.deepEqual(host.launches.map(browser => browser.closed), [false, true]);
  } finally { await host.server.close(); }
});

it("lets a queued third UCPath worker reuse the overflow profile as soon as that tab releases", async () => {
  const host = fakeHost(undefined, 3), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  const third = workerPipe(host.server, "worker-three");
  for (const worker of [first, second, third]) worker.raw();
  try {
    assert.equal((await first.request(open("ucpath"))).kind, "workflow-browser-response");
    const overflow = await second.request(open("ucpath"));
    assert.ok(overflow.kind === "workflow-browser-response");
    const waiting = third.request(open("ucpath"));
    void waiting.catch(() => undefined);
    await settleAll();
    assert.ok(third.responses.some(response => response.kind === "workflow-browser-waiting"));
    assert.equal(host.launches.length, 2);
    assert.equal((await second.request({ type: "release", attachment: overflow.id, closeTab: false })).kind, "workflow-browser-done");
    assert.equal((await waiting).kind, "workflow-browser-response");
    assert.equal(host.attachments.at(-1)?.tab, host.attachments[1]?.tab);
    assert.equal(host.launches.length, 2);
  } finally { await host.server.close(); }
});

it("discards only the released UCPath profile owned by the recovering claim", async () => {
  const host = fakeHost(undefined, 2), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  first.raw();
  second.raw();
  try {
    assert.equal((await first.request(open("ucpath"))).kind, "workflow-browser-response");
    const overflow = await second.request(open("ucpath"));
    assert.ok(overflow.kind === "workflow-browser-response");
    assert.equal((await second.request({ type: "release", attachment: overflow.id, closeTab: true })).kind, "workflow-browser-done");
    const discard = { type: "discard", profileDirectory: PROFILE, system: "ucpath" } as const;
    host.control.identity = "another-claim";
    assert.equal((await second.request(discard)).kind, "workflow-browser-refused");
    assert.deepEqual(host.discarded, []);
    host.control.identity = "claim-one";
    const discarded = await second.request(discard);
    assert.ok(discarded.kind === "workflow-browser-profile-discarded");
    assert.equal(discarded.profileDirectory, OVERFLOW_PROFILE);
    assert.deepEqual(host.discarded, [OVERFLOW_PROFILE]);
    assert.deepEqual(host.launches.map(browser => browser.closed), [false, true]);
    assert.equal((await second.request(open("ucpath"))).kind, "workflow-browser-response");
    assert.deepEqual(host.launches.map(browser => browser.profileDirectory), [PROFILE, OVERFLOW_PROFILE, OVERFLOW_PROFILE]);
  } finally { await host.server.close(); }
});

it("retries a recovering UCPath claim on the profile it discarded after the shared UCPath tab frees during the discard", async () => {
  const host = fakeHost(undefined, 2), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  first.raw();
  second.raw();
  try {
    const held = await first.request(open("ucpath"));
    assert.ok(held.kind === "workflow-browser-response");
    const overflow = await second.request(open("ucpath"));
    assert.ok(overflow.kind === "workflow-browser-response");
    const originalLogin = await second.request({ type: "acquire-login", attachment: overflow.id });
    assert.equal(originalLogin.kind, "workflow-browser-done");
    assert.equal((await second.request({ type: "release", attachment: overflow.id, closeTab: true })).kind, "workflow-browser-done");
    const gate = Promise.withResolvers<void>();
    host.control.discardProfile = () => gate.promise;
    const discarding = second.request({ type: "discard", profileDirectory: PROFILE, system: "ucpath" });
    await settleAll();
    assert.equal((await first.request({ type: "release", attachment: held.id, closeTab: false })).kind, "workflow-browser-done");
    gate.resolve();
    const discarded = await discarding;
    assert.ok(discarded.kind === "workflow-browser-profile-discarded");
    assert.equal(discarded.profileDirectory, OVERFLOW_PROFILE);
    const shared = await first.request(open("ucpath"));
    assert.ok(shared.kind === "workflow-browser-response");
    let granted = false;
    const waiting = first.request({ type: "acquire-login", attachment: shared.id }).then(receipt => { granted = true; return receipt; });
    await settleAll();
    assert.equal(granted, false);
    assert.equal((await second.request({ type: "release-login", login: originalLogin.id })).kind, "workflow-browser-done");
    const interimLogin = await waiting;
    assert.equal(interimLogin.kind, "workflow-browser-done");
    assert.equal((await first.request({ type: "release-login", login: interimLogin.id })).kind, "workflow-browser-done");
    assert.equal((await first.request({ type: "release", attachment: shared.id, closeTab: false })).kind, "workflow-browser-done");
    const retry = await second.request(open("ucpath"));
    assert.ok(retry.kind === "workflow-browser-response");
    assert.equal(retry.profileDirectory, OVERFLOW_PROFILE);
    assert.equal(host.attachments.at(-1)?.tab.profileDirectory, OVERFLOW_PROFILE);
    const retryLogin = await second.request({ type: "acquire-login", attachment: retry.id });
    assert.equal(retryLogin.kind, "workflow-browser-done");
    assert.equal((await second.request({ type: "release-login", login: retryLogin.id })).kind, "workflow-browser-done");
    assert.equal((await second.request({ type: "release", attachment: retry.id, closeTab: true })).kind, "workflow-browser-done");
    const next = await second.request(open("ucpath"));
    assert.ok(next.kind === "workflow-browser-response");
    assert.equal(next.profileDirectory, PROFILE);
  } finally { await host.server.close(); }
});

it("reports the same profile directory for a UCPath replacement that reopens on the overflow profile", async () => {
  const host = fakeHost(undefined, 2), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  first.raw();
  second.raw();
  try {
    assert.equal((await first.request(open("ucpath"))).kind, "workflow-browser-response");
    const original = await second.request(open("ucpath"));
    assert.ok(original.kind === "workflow-browser-response");
    assert.equal((await second.request({ type: "release", attachment: original.id, closeTab: true })).kind, "workflow-browser-done");
    const replacement = await second.request(open("ucpath"));
    assert.ok(replacement.kind === "workflow-browser-response");
    assert.notEqual(replacement.id, original.id);
    assert.equal(replacement.profileDirectory, original.profileDirectory);
    assert.equal(replacement.profileDirectory, OVERFLOW_PROFILE);
  } finally { await host.server.close(); }
});

it("refuses a Duo cookie removal Chromium never answers as unproved at the close-proof deadline and still closes Chromium", async () => {
  const host = fakeHost(), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  first.raw();
  second.raw();
  assert.equal((await first.request(open("crm"))).kind, "workflow-browser-response");
  host.control.clearDuo = () => new Promise(() => {});
  const discarding = second.request({ type: "discard", profileDirectory: PROFILE, system: "crm" });
  await settleAll();
  host.expire(1_000);
  const refused = await discarding;
  assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "closing-unproved");
  assert.equal(host.control.discards, 0, "another worker's attached tab kept the profile");
  await Promise.allSettled([first.release(), second.release()]);
  await host.server.close();
  assert.equal(host.launches[0]?.closed, true, "native teardown proceeds past the unanswered removal");
});
