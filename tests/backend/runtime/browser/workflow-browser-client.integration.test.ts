import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type ConnectOverCDPTransport } from "playwright";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../../src/models/config/secrets.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import { createSharedCdpPipe, workerCdpCommand } from "../../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { createWorkflowBrowserClient } from "../../../../src/backend/runtime/browser/workflow-browser-client.js";
import { BrowserHostRequest, BrowserHostResponse, type BrowserHostOperation } from "../../../../src/backend/runtime/browser/workflow-browser-messages.js";
import {
  connectWorkflowBrowserChild, serveWorkflowBrowser, type WorkflowBrowserChromium,
} from "../../../../src/backend/runtime/browser/workflow-browser-server.js";
import { createIpcRouter, type IpcEndpoint } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { installNativeSsoGuard } from "../../../../src/backend/systems/browser-shared/ucsd-sso-guard.js";
import { submitPinnedUcsdSsoCredentials } from "../../../../src/backend/systems/browser-shared/ucsd-sso.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { LISTED_SSO } from "../../../support/fixtures/sign-in-refusal-probes.js";
import { scaledMs } from "../../../support/time-scale.js";

const SSO = LISTED_SSO;
const PASSWORD = `synthetic-password-${randomUUID()}`;
const FORM = `<form action="${SSO}" method="post"><input id="ssousername" name="username"><input id="ssopassword" type="password" name="password"><button name="_eventId_proceed">Sign in</button></form>`;
// Diagnostic switches that would print Playwright protocol frames or Node IPC internals in a worker that inherited them.
const DIAGNOSTICS = { DEBUG: "pw:*", PWDEBUG: "1", NODE_DEBUG: "child_process,net,stream", DEBUG_COLORS: "0" };
// The relay is a real Node IPC child launched with the worker's bootstrap environment; every frame crosses its pipe both ways.
const RelayFrame = z.strictObject({ to: z.enum(["host", "worker"]), frame: z.unknown() });
const RELAY = "process.on('message', message => process.send(message)); process.on('disconnect', () => process.exit(0)); if (process.env.NODE_DEBUG) console.error('diagnostics inherited');";

afterEach(() => { vi.restoreAllMocks(); });

function captureOutput(): string[] {
  const lines: string[] = [];
  const record = (...values: unknown[]) => { lines.push(values.map(value => value instanceof Error ? `${value.message} ${String(value.stack)}` : String(value)).join(" ")); };
  for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) vi.spyOn(console, method).mockImplementation(record);
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
      record(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });
  }
  return lines;
}

function startRelay() {
  const environment = workerBootstrapEnvironment({ ...process.env, ...DIAGNOSTICS });
  const relay = spawn(process.execPath, ["-e", RELAY], { env: environment, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const output: string[] = [];
  for (const stream of [relay.stdout, relay.stderr]) stream?.on("data", (chunk: Buffer) => { output.push(chunk.toString("utf8")); });
  return { relay, environment, output };
}

async function launchSharedChromium(profileDirectory: string) {
  let owned: OwnedBrowserProcess | undefined, shared: ReturnType<typeof createSharedCdpPipe> | undefined;
  const host = await DEFAULT_BROWSER_LAUNCHER.launch({
    profileDirectory, headless: true, nativeOnly: true, extensionDirectory: "", acceptDownloads: false,
    downloadsPath: profileDirectory, viewport: null, timeoutMs: scaledMs(10_000),
    ownedProcess: value => { owned = value; }, sharedPipe: value => { shared = value; },
  });
  assert.ok(shared && owned);
  return { host, pipe: shared, owned };
}

it("submits the guarded login over real worker IPC with diagnostics requested, keeping the password out of output, traces and refusals", async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), "relay-shared-sso-"));
  const output = captureOutput(), refusals: string[] = [];
  const { relay, environment, output: relayOutput } = startRelay();
  let ipcCarriedPassword = false, posted: string | null = null;
  let owned: OwnedBrowserProcess | undefined;
  try {
    for (const key of Object.keys(DIAGNOSTICS)) assert.equal(environment[key], undefined, `${key} never reaches a worker`);
    const chrome = await launchSharedChromium(profileDirectory);
    owned = chrome.owned;
    const [tab, other] = await Promise.all([chrome.host.newPage(), chrome.host.newPage()]);
    await other.setContent("<title>Other system</title>");
    const probe = await chrome.host.newCDPSession(tab);
    const { targetInfo } = await probe.send("Target.getTargetInfo").finally(() => probe.detach());
    const attachment = randomUUID();
    const connection = await chrome.pipe.attach({ targetId: targetInfo.targetId, cookieHost: () => URL.parse(tab.url())?.hostname ?? "",
      deliver: message => { relay.send({ to: "worker", frame: { kind: "workflow-browser-message", attachment, message } }); },
      disconnected: () => transport.onclose?.() });
    const transport: ConnectOverCDPTransport = {
      send: message => {
        const request = { to: "host", frame: { kind: "workflow-browser-send", attachment, command: workerCdpCommand(message) } };
        ipcCarriedPassword ||= JSON.stringify(request).includes(PASSWORD);
        relay.send(request);
      },
      close: () => transport.onclose?.(),
    };
    relay.on("message", (value: unknown) => {
      const raw = RelayFrame.parse(value);
      if (raw.to === "host") {
        const request = BrowserHostRequest.parse(raw.frame);
        if (request.kind === "workflow-browser-send") connection.send(request.command);
        return;
      }
      const response = BrowserHostResponse.parse(raw.frame);
      if (response.kind !== "workflow-browser-message") return;
      const error = response.message["error"];
      if (error !== undefined) refusals.push(JSON.stringify(error));
      transport.onmessage?.(response.message);
    });
    const worker = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: scaledMs(5_000) });
    const context = worker.contexts()[0], page = context?.pages()[0];
    assert.ok(context && page);
    assert.equal(context.pages().length, 1, "the worker sees only its leased tab");
    await installNativeSsoGuard(context);
    await context.route("**/*", async route => {
      if (route.request().method() === "POST") {
        posted = new URLSearchParams(route.request().postData() ?? "").get("password");
        await route.fulfill({ contentType: "text/html", body: "Awaiting native MFA" });
      } else await route.fulfill({ contentType: "text/html", body: FORM });
    });
    await page.goto(SSO);
    await submitPinnedUcsdSsoCredentials(page, async () => ({ userId: "synthetic-user", password: PASSWORD }), () => {}, scaledMs(5_000),
      "/tritON/profile/SAML2/Redirect/SSO");
    assert.equal(await page.locator("body").textContent(), "Awaiting native MFA");
    assert.equal(posted, PASSWORD, "the guarded POST carried the password");
    assert.ok(ipcCarriedPassword, "the password crossed the worker IPC pipe");
    assert.equal(await other.title(), "Other system", "the other system's tab is untouched");
    await connection.close();
    await worker.close();
  } finally {
    if (relay.connected) relay.disconnect();
    if (relay.exitCode === null && relay.signalCode === null) await once(relay, "exit");
    if (owned !== undefined) await owned.stop(scaledMs(5_000), true);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
  for (const line of [...output, ...refusals, ...relayOutput]) assert.equal(line.includes(PASSWORD), false, `password leaked into: ${line.slice(0, 80)}`);
  assert.deepEqual(relayOutput, [], "the worker-environment process printed no diagnostics");
});

it("refuses context-wide cookie commands on a page session and scopes page cookie reads to the leased tab", async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), "relay-shared-cookies-"));
  let owned: OwnedBrowserProcess | undefined;
  try {
    const chrome = await launchSharedChromium(profileDirectory);
    owned = chrome.owned;
    const tab = await chrome.host.newPage();
    await chrome.host.addCookies([{ name: "other-system", value: "other-session", domain: "other.example", path: "/" },
      { name: "leased-system", value: "leased-session", domain: "leased.example", path: "/" }]);
    const probe = await chrome.host.newCDPSession(tab);
    const { targetInfo } = await probe.send("Target.getTargetInfo").finally(() => probe.detach());
    const attachment = randomUUID();
    const transport: ConnectOverCDPTransport = { send: message => { connection.send(workerCdpCommand(message)); }, close: () => transport.onclose?.() };
    const connection = await chrome.pipe.attach({ targetId: targetInfo.targetId, cookieHost: () => "leased.example",
      deliver: message => {
        const response = BrowserHostResponse.parse(JSON.parse(JSON.stringify({ kind: "workflow-browser-message", attachment, message })));
        // Worker IPC always delivers on a later turn, never inside Playwright's own send.
        if (response.kind === "workflow-browser-message") setImmediate(() => transport.onmessage?.(response.message));
      },
      disconnected: () => transport.onclose?.() });
    const worker = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: scaledMs(5_000) });
    const page = worker.contexts()[0]?.pages()[0];
    assert.ok(page);
    const session = await page.context().newCDPSession(page);
    await assert.rejects(session.send("Network.getAllCookies"), /browser-wide/u);
    await assert.rejects(session.send("Network.setCookie", { name: "planted", value: "x", url: "https://other.example/" }), /browser-wide/u);
    await assert.rejects(session.send("Network.setCookies", { cookies: [{ name: "planted", value: "x", url: "https://other.example/" }] }), /browser-wide/u);
    await assert.rejects(session.send("Network.deleteCookies", { name: "other-system", domain: "other.example" }), /browser-wide/u);
    await assert.rejects(session.send("Network.clearBrowserCookies"), /browser-wide/u);
    await assert.rejects(session.send("Network.clearBrowserCache"), /browser-wide/u);
    const read = await session.send("Network.getCookies", { urls: ["https://other.example/", "https://leased.example/"] });
    assert.deepEqual(read.cookies.map(cookie => cookie.name), ["leased-system"]);
    assert.deepEqual((await chrome.host.cookies()).map(cookie => cookie.name).sort(), ["leased-system", "other-system"]);
    await connection.close();
    await worker.close();
  } finally {
    if (owned !== undefined) await owned.stop(scaledMs(5_000), true);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
});

const PROFILE = "/relay/profile/workflow-host";
const FINGERPRINT = FingerprintSchema.parse("a".repeat(64));
type FakeTab = { closed: boolean; isClosed(): boolean; close(): Promise<void> };
function fakeTab(): FakeTab {
  const tab: FakeTab = { closed: false, isClosed: () => tab.closed, close: async () => { tab.closed = true; } };
  return tab;
}
const open = (system: "onbase" | "crm"): BrowserHostOperation => ({ type: "open", system, browserMode: "headless", fingerprint: FINGERPRINT, profileDirectory: PROFILE });
const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });
const settleAll = async () => { for (let turn = 0; turn < 10; turn++) await settle(); };

function fakeHost() {
  const clock = manualClock(new Date("2026-12-05T12:00:00.000Z"));
  const deadlines = new Set<{ at: number; run(): void }>(), faults: unknown[] = [];
  const launches: { closed: boolean; crash(): void }[] = [];
  const attachments: { tab: FakeTab; closed: boolean; disconnected(): void }[] = [];
  const control: { attachCalls: number; attach?: () => Promise<void>; closeTab(tab: FakeTab): Promise<void> } = {
    attachCalls: 0, async closeTab(tab) { await tab.close(); } };
  const chrome: WorkflowBrowserChromium<FakeTab> = {
    profileDirectory: PROFILE,
    async launch() {
      let lost: () => void = () => undefined;
      const browser = { closed: false, crash() { lost(); } };
      launches.push(browser);
      return { openTab: async () => fakeTab(),
        async close() { browser.closed = true; }, onDisconnect(callback) { lost = callback; } };
    },
    async attach(tab, input) {
      control.attachCalls++;
      await control.attach?.();
      const entry = { tab, closed: false, disconnected: input.disconnected };
      attachments.push(entry);
      return { revision: 1, send() {}, async close() { entry.closed = true; } };
    },
    async startDuo() { return { async stop() {} }; },
    async discard() {},
    closeTab: tab => control.closeTab(tab),
  };
  const server = serveWorkflowBrowser({ chrome, admission: { assertProfileRuntime() {} },
    config: { browser: { closeProofMs: 1_000 }, timeouts: { sessionAcquireMs: 5_000 } }, clock,
    scheduler: { schedule(at, run) { const entry = { at, run }; deadlines.add(entry); return { cancel() { deadlines.delete(entry); } }; } },
    leases: { get: () => undefined }, duo: { identity: () => FINGERPRINT }, onFault: error => { faults.push(error); } });
  const expire = (ms: number) => {
    clock.advanceMonotonic(ms);
    for (const deadline of [...deadlines]) if (deadline.at <= clock.monotonicMs()) { deadlines.delete(deadline); deadline.run(); }
  };
  return { server, control, launches, attachments, faults, expire };
}

/** One worker's IPC pair: frames are serialized and delivered on a later turn, as child.send does. */
function workerPipe(server: ReturnType<typeof fakeHost>["server"]) {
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
  const release = connectWorkflowBrowserChild(server, child, "worker-one",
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
        const response = responses.find(entry => "id" in entry && entry.id === id);
        if (response !== undefined) return response;
      }
      throw new Error("no shared browser response");
    },
    kill() { child.connected = false; for (const listener of closeListeners) listener(); },
  };
}

it("holds a killed OnBase worker's exit settlement until its tab detaches and closes", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  assert.equal((await worker.request(open("onbase"))).kind, "workflow-browser-response");
  const detach = Promise.withResolvers<void>();
  host.control.closeTab = async tab => { await detach.promise; await tab.close(); };
  worker.kill();
  let settled = false;
  const released = worker.release().then(() => { settled = true; });
  await settleAll();
  assert.equal(settled, false, "exit settlement waits for the delayed detachment");
  detach.resolve();
  await released;
  assert.equal(host.attachments[0]?.closed, true, "the worker's CDP attachment is detached");
  assert.equal(host.attachments[0]?.tab.closed, true, "the exclusive OnBase tab is closed");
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
