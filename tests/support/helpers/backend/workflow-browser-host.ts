import { randomUUID } from "node:crypto";
import { createParentLoginMutex } from "../../../../src/backend/runtime/browser/parent-login-mutex.js";
import { createWorkflowBrowserClient } from "../../../../src/backend/runtime/browser/workflow-browser-client.js";
import { BrowserHostResponse, type BrowserHostOperation } from "../../../../src/backend/runtime/browser/workflow-browser-messages.js";
import { connectWorkflowBrowserChild, serveWorkflowBrowser, type WorkflowBrowserChromium } from "../../../../src/backend/runtime/browser/workflow-browser-server.js";
import type { DuoCeremonyScope } from "../../../../src/backend/runtime/browser/workflow-duo-provider.js";
import { createIpcRouter, type IpcEndpoint } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { FingerprintSchema, type BrowserSystemId } from "../../../../src/rules/identity/ids.js";
import { DuoCeremonyLeaseRecordSchema, type DuoCeremonyLeaseRecord } from "../../../../src/rules/sessions/duo-ceremony-lease.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

export const PROFILE = "/relay/profile/workflow-host";
export const OVERFLOW_PROFILE = "/relay/profile/workflow-host-ucpath";
export const SESSION = `synthetic-session-${randomUUID()}`;
export const FINGERPRINT = FingerprintSchema.parse("a".repeat(64));
export const fixtureCeremonyLease = () => DuoCeremonyLeaseRecordSchema.parse({ credentialKey: FINGERPRINT, generation: 1, holder: { workerId: "worker-one", system: "crm" },
  state: "held", acquiredAt: "2026-12-05T12:00:00.000Z", expiresAt: "2026-12-05T12:10:00.000Z", version: 1, createdAt: "2026-12-05T12:00:00.000Z", updatedAt: "2026-12-05T12:00:00.000Z" });
export type FakeTab = { profileDirectory: string; closed: boolean; isClosed(): boolean; close(): Promise<void> };
function fakeTab(profileDirectory: string): FakeTab {
  const tab: FakeTab = { profileDirectory, closed: false, isClosed: () => tab.closed, close: async () => { tab.closed = true; } };
  return tab;
}
export const open = (system: "onbase" | "crm" | "ucpath"): BrowserHostOperation => ({ type: "open", system, browserMode: "headless", fingerprint: FINGERPRINT, profileDirectory: PROFILE });
export const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });
export const settleAll = async () => { for (let turn = 0; turn < 10; turn++) await settle(); };

type Launch = { profileDirectory: string; closed: boolean; crash(): void };
type Attached = { tab: FakeTab; closed: boolean; disconnected(): void };
type DuoStart = { scope: DuoCeremonyScope; stops: number };
type HostControl = { attachCalls: number; attach?: () => Promise<void>; openTab?: () => Promise<void>; closeTab(tab: FakeTab): Promise<void>;
  closeConnection?: (tab: FakeTab) => Promise<void>; scope: ReadonlySet<BrowserSystemId>; closeBrowser?: () => Promise<void>;
  detach: "detached" | "browser-lost"; identity: string | undefined; lease: DuoCeremonyLeaseRecord | undefined; install?: () => Promise<void>; stopDuo?: () => Promise<void>; clearDuo?: () => Promise<void>; discardProfile?: () => Promise<void>; discards: number };
type HostRecords = { control: HostControl; launches: Launch[]; attachments: Attached[]; duo: DuoStart[]; discarded: string[] };

function fakeChromium({ control, launches, attachments, duo, discarded }: HostRecords): WorkflowBrowserChromium<FakeTab> {
  return {
    profileDirectory: profile => profile === "shared" ? PROFILE : OVERFLOW_PROFILE,
    signIn: () => "sign-in-one",
    async launch(_mode, _config, profile: "shared" | "ucpath-overflow" = "shared") {
      const profileDirectory = profile === "shared" ? PROFILE : OVERFLOW_PROFILE;
      let lost: () => void = () => undefined;
      const browser = { profileDirectory, closed: false, crash() { lost(); } };
      launches.push(browser);
      return { async openTab(capture) { const tab = fakeTab(profileDirectory); capture(tab); await control.openTab?.(); return tab; }, async clearDuoState() { await control.clearDuo?.(); },
        async close() { await control.closeBrowser?.(); browser.closed = true; }, onDisconnect(callback) { lost = callback; } };
    },
    async attach(tab, input) {
      control.attachCalls++;
      await control.attach?.();
      const entry = { tab, closed: false, disconnected: input.disconnected };
      attachments.push(entry);
      return { revision: 1, send() {}, async close() { await control.closeConnection?.(tab); entry.closed = true; return control.detach; } };
    },
    async startDuo(_tab, _config, scope) {
      const entry = { scope, stops: 0 };
      duo.push(entry);
      const stop = async () => { entry.stops++; await control.stopDuo?.(); };
      const aborted = Promise.withResolvers<never>();
      const abort = () => { aborted.reject(new Error("synthetic install cancelled")); };
      scope.signal?.addEventListener("abort", abort, { once: true });
      try { await Promise.race([control.install?.(), aborted.promise]); }
      catch (error) { scope.retainBroker?.(stop); throw error; }
      finally { scope.signal?.removeEventListener("abort", abort); }
      return { stop };
    },
    async discard(profile: "shared" | "ucpath-overflow" = "shared") {
      control.discards++;
      await control.discardProfile?.();
      discarded.push(profile === "shared" ? PROFILE : OVERFLOW_PROFILE);
    },
    async closeTab(tab, closeMain) { if (closeMain) await control.closeTab(tab); },
  };
}

export function fakeHost(sessionAcquireMs?: number, defaultWorkers = 1) {
  const clock = manualClock(new Date("2026-12-05T12:00:00.000Z"));
  const deadlines = new Set<{ at: number; run(): void }>(), faults: unknown[] = [];
  const records: HostRecords = { launches: [], attachments: [], duo: [], discarded: [],
    control: { attachCalls: 0, async closeTab(tab) { await tab.close(); }, scope: new Set(["crm", "onbase", "ucpath"]), detach: "detached", identity: "claim-one", lease: undefined, discards: 0 } };
  const { control } = records;
  const resolved = resolveConfigWithProvenance({}, hostConfigFacts({}), clock).config;
  const config = { ...resolved, timeouts: { ...resolved.timeouts, sessionAcquireMs: sessionAcquireMs ?? resolved.timeouts.sessionAcquireMs } };
  const scheduler = { schedule(at: number, run: () => void) { const entry = { at, run }; deadlines.add(entry); return { cancel() { deadlines.delete(entry); } }; } };
  const server = serveWorkflowBrowser({ chrome: fakeChromium(records), admission: { assertProfileRuntime() {} }, acquireLogin: createParentLoginMutex(),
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
  return { server, control, launches: records.launches, attachments: records.attachments, discarded: records.discarded, duo: records.duo, faults, expire, scheduler, clock, navigationMs: config.timeouts.navigationMs };
}

export function workerPipe(server: ReturnType<typeof fakeHost>["server"], workerId = "worker-one") {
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
