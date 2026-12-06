import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type ConnectOverCDPTransport } from "playwright";
import { it } from "vitest";
import { z } from "zod";
import { DEVELOPMENT_DEBUG_MIRROR_ENV, workerBootstrapEnvironment } from "../../../../src/models/config/secrets.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import { createSharedCdpPipe, workerCdpCommand } from "../../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { createWorkflowBrowserClient } from "../../../../src/backend/runtime/browser/workflow-browser-client.js";
import { BrowserHostResponse, type BrowserHostOperation } from "../../../../src/backend/runtime/browser/workflow-browser-messages.js";
import {
  closingSharedBrowser, connectWorkflowBrowserChild, serveWorkflowBrowser, type WorkflowBrowserChromium,
} from "../../../../src/backend/runtime/browser/workflow-browser-server.js";
import { createIpcRouter, type IpcEndpoint } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { FingerprintSchema, PositiveIntSchema, type BrowserSystemId } from "../../../../src/rules/identity/ids.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import type { DuoCeremonyScope } from "../../../../src/backend/runtime/browser/workflow-duo-provider.js";
import { DuoCeremonyLeaseRecordSchema, type DuoCeremonyLeaseRecord } from "../../../../src/rules/sessions/duo-ceremony-lease.js";
import { LISTED_SSO } from "../../../support/fixtures/sign-in-refusal-probes.js";
import { scaledMs } from "../../../support/time-scale.js";

const SSO = LISTED_SSO;
const PASSWORD = `synthetic-password-${randomUUID()}`, SESSION = `synthetic-session-${randomUUID()}`;
const FORM = `<form action="${SSO}" method="post"><input id="ssousername" name="username"><input id="ssopassword" type="password" name="password"><button name="_eventId_proceed">Sign in</button></form>`;
// Diagnostic switches that print Playwright protocol frames or Node IPC internals in a process that keeps them.
const DIAGNOSTICS = { DEBUG: "pw:*", PWDEBUG: "1", NODE_DEBUG: "child_process,net,stream", DEBUG_COLORS: "0" };
const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const Frame = z.looseObject({ kind: z.string() });

// The BFF side: the shared Chromium and its CDP pipe, relaying one leased tab over Node IPC as the host does.
const REPORT = `process.on("uncaughtException", error => { process.send({ kind: "failed", error: String(error?.stack ?? error) }, () => process.exit(1)); });
  process.on("unhandledRejection", error => { process.send({ kind: "failed", error: String(error?.stack ?? error) }, () => process.exit(1)); });`;
const HOST = `
  import { randomUUID } from "node:crypto";
  ${REPORT}
  import { DEFAULT_BROWSER_LAUNCHER } from "./src/backend/runtime/browser/native-browser.ts";
  let owned, shared;
  const directory = process.argv.at(-1);
  process.send({ kind: "stage", stage: "imported" });
  const host = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: directory, headless: true, nativeOnly: true, extensionDirectory: "",
    acceptDownloads: false, downloadsPath: directory, viewport: null, timeoutMs: 10000, ownedProcess: value => { owned = value; }, sharedPipe: value => { shared = value; } });
  process.send({ kind: "stage", stage: "launched" });
  const [tab, other] = [await host.newPage(), await host.newPage()];
  process.send({ kind: "stage", stage: "pages" });
  await other.evaluate(() => { document.title = "Other system"; });
  const probe = await host.newCDPSession(tab);
  const { targetInfo } = await probe.send("Target.getTargetInfo").finally(() => probe.detach());
  const attachment = randomUUID();
  process.send({ kind: "stage", stage: "target" });
  const connection = await shared.attach({ targetId: targetInfo.targetId, cookieHost: () => URL.parse(tab.url())?.hostname ?? "",
    deliver: message => { process.send({ kind: "workflow-browser-message", attachment, message }); }, disconnected: () => undefined });
  process.on("message", async frame => {
    if (frame.kind === "workflow-browser-send") { connection.send(frame.command); return; }
    const title = await other.title();
    await connection.close();
    await owned.stop(10000, true);
    process.send({ kind: "finished", title }, () => process.exit(0));
  });
  process.send({ kind: "ready", attachment });
`;

// The worker side: Playwright over the leased tab, submitting the guarded login.
const WORKER = `
  import { chromium } from "playwright";
  ${REPORT}
  import { workerCdpCommand } from "./src/backend/runtime/browser/shared-cdp-pipe.ts";
  import { installNativeSsoGuard } from "./src/backend/systems/browser-shared/ucsd-sso-guard.ts";
  import { submitPinnedUcsdSsoCredentials } from "./src/backend/systems/browser-shared/ucsd-sso.ts";
  const refusals = [];
  let attachment, start;
  const transport = { send: message => { process.send({ kind: "workflow-browser-send", attachment, command: workerCdpCommand(message) }); }, close: () => transport.onclose?.() };
  process.on("message", frame => {
    if (frame.kind === "start") { attachment = frame.attachment; start(frame); return; }
    if (frame.message.error !== undefined) refusals.push(JSON.stringify(frame.message.error));
    transport.onmessage?.(frame.message);
  });
  process.send({ kind: "listening" });
  const input = await new Promise(resolve => { start = resolve; });
  const worker = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: 10000 });
  const context = worker.contexts()[0], page = context.pages()[0];
  await installNativeSsoGuard(context);
  let posted = null;
  await context.route("**/*", async route => {
    if (route.request().method() === "POST") {
      posted = new URLSearchParams(route.request().postData() ?? "").get("password");
      await route.fulfill({ contentType: "text/html", body: "Awaiting native MFA" });
    } else await route.fulfill({ contentType: "text/html", body: input.form, headers: { "set-cookie": "relay-session=" + input.session + "; Path=/; Secure" } });
  });
  await page.goto(input.sso);
  await submitPinnedUcsdSsoCredentials(page, async () => ({ userId: "synthetic-user", password: input.password }), () => {}, 10000,
    "/tritON/profile/SAML2/Redirect/SSO");
  const cookies = await context.cookies(input.sso);
  const result = { kind: "result", pages: context.pages().length, body: await page.locator("body").textContent(), posted: posted === input.password,
    session: cookies.some(cookie => cookie.value === input.session), refusals };
  await worker.close();
  process.send(result, () => process.exit(0));
`;

function child(script: string, environment: NodeJS.ProcessEnv, profileDirectory = "") {
  const process_ = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, profileDirectory],
    { cwd: ROOT, env: environment, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const output: string[] = [];
  for (const stream of [process_.stdout, process_.stderr]) stream?.on("data", (chunk: Buffer) => { output.push(chunk.toString("utf8")); });
  return { process: process_, output };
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

it("submits the guarded login across the production host and worker bootstraps with diagnostics requested, keeping the password and session cookie out of every output", async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), "relay-shared-sso-"));
  // The normal development launcher hands the backend the operator's environment; the worker bootstrap filters it.
  const requested = { ...process.env, ...DIAGNOSTICS, [DEVELOPMENT_DEBUG_MIRROR_ENV]: "1" }, workerEnvironment = workerBootstrapEnvironment(requested);
  for (const key of Object.keys(DIAGNOSTICS)) assert.equal(workerEnvironment[key], undefined, `${key} never reaches a worker`);
  // PWDEBUG opens Playwright's interactive inspector rather than printing, so the unattended backend keeps every printing switch.
  const host = child(HOST, { ...requested, PWDEBUG: undefined }, profileDirectory), worker = child(WORKER, workerEnvironment);
  let ipcCarriedPassword = false, result: z.infer<typeof Frame> | undefined, title: unknown, attachment: unknown, listening = false;
  const failures: unknown[] = [], seen: string[] = [];
  const tail = (output: string[]) => output.join("").split("\n").filter(line => !/^(NET|STREAM|CHILD_PROCESS) /u.test(line)).join("\n").slice(-3000);
  // A hang otherwise ends at the test timeout with no evidence of the stalled side.
  const deadline = setTimeout(() => {
    failures.push(["deadline", seen.slice(-12), { host: tail(host.output), worker: tail(worker.output) }]);
    for (const process_ of [host.process, worker.process]) process_.kill("SIGKILL");
  }, scaledMs(40_000));
  // Node drops IPC messages that arrive before the child's listener, so start waits for both sides.
  const start = () => { if (listening && attachment !== undefined) worker.process.send({ kind: "start", attachment, password: PASSWORD, session: SESSION, sso: SSO, form: FORM }); };
  try {
    host.process.on("message", (value: unknown) => {
      const frame = Frame.parse(value);
      seen.push(`host:${frame.kind === "stage" ? String(frame["stage"]) : frame.kind}`);
      if (frame.kind === "stage") return;
      if (frame.kind === "failed") { failures.push(["host", frame["error"]]); worker.process.kill("SIGKILL"); }
      else if (frame.kind === "ready") { attachment = frame["attachment"]; start(); }
      else if (frame.kind === "finished") title = frame["title"];
      else worker.process.send(frame);
    });
    worker.process.on("message", (value: unknown) => {
      const frame = Frame.parse(value);
      ipcCarriedPassword ||= JSON.stringify(frame).includes(PASSWORD);
      seen.push(`worker:${frame.kind}`);
      if (frame.kind === "failed") { failures.push(["worker", frame["error"]]); host.process.send({ kind: "finish" }); }
      else if (frame.kind === "listening") { listening = true; start(); }
      else if (frame.kind === "result") { result = frame; host.process.send({ kind: "finish" }); } else host.process.send(frame);
    });
    await Promise.all([once(worker.process, "exit"), once(host.process, "exit")]);
  } finally {
    clearTimeout(deadline);
    for (const process_ of [host.process, worker.process]) if (process_.exitCode === null && process_.signalCode === null) process_.kill("SIGKILL");
    rmSync(profileDirectory, { recursive: true, force: true });
  }
  // Diagnostic frames are expected in the backend's output; the failure message keeps only the rest.
  const plain = [...host.output, ...worker.output].join("").split("\n").filter(line => !/^(pw:|NET |STREAM |CHILD_PROCESS |\s|\d{4}-)/u.test(line));
  assert.deepEqual(failures, [], `${JSON.stringify(failures)}\n${plain.join("\n").slice(-2000)}`);
  // Protocol refusals such as a context lost to navigation are expected; they must only never carry the password.
  assert.deepEqual({ ...result, refusals: undefined }, { kind: "result", pages: 1, body: "Awaiting native MFA", posted: true, session: true, refusals: undefined });
  for (const marker of [PASSWORD, SESSION]) assert.equal(JSON.stringify(result).includes(marker), false, "no refusal carried a credential");
  assert.equal(title, "Other system", "the other system's tab is untouched");
  assert.ok(ipcCarriedPassword, "the password crossed the worker IPC pipe");
  assert.ok(host.output.join("").includes("pw:"), "the backend's requested Playwright diagnostics were active");
  for (const [name, output] of [["backend", host.output], ["worker", worker.output]] as const) {
    for (const [kind, marker] of [["password", PASSWORD], ["session cookie", SESSION]] as const) {
      const text = output.join(""), at = text.indexOf(marker);
      assert.equal(at, -1, `${kind} leaked into ${name} output: ${text.slice(Math.max(0, at - 200), at).replaceAll(/\s+/gu, " ")}`);
    }
  }
  assert.deepEqual(worker.output, [], "the worker process printed no diagnostics");
}, 120_000);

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
const open = (system: "onbase" | "crm" | "ucpath"): BrowserHostOperation => ({ type: "open", system, browserMode: "headless", fingerprint: FINGERPRINT, profileDirectory: PROFILE });
const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });
const settleAll = async () => { for (let turn = 0; turn < 10; turn++) await settle(); };

function fakeHost() {
  const clock = manualClock(new Date("2026-12-05T12:00:00.000Z"));
  const deadlines = new Set<{ at: number; run(): void }>(), faults: unknown[] = [];
  const launches: { closed: boolean; crash(): void }[] = [];
  const attachments: { tab: FakeTab; closed: boolean; disconnected(): void }[] = [];
  const duo: { scope: DuoCeremonyScope; stops: number }[] = [];
  const config = resolveConfigWithProvenance({}, hostConfigFacts({}), clock).config;
  const control: { attachCalls: number; attach?: () => Promise<void>; closeTab(tab: FakeTab): Promise<void>; scope: ReadonlySet<BrowserSystemId>; closeBrowser?: () => Promise<void>;
    detach: "detached" | "browser-lost"; identity: string | undefined; lease: DuoCeremonyLeaseRecord | undefined; install?: () => Promise<void>; stopDuo?: () => Promise<void>; discards: number } = {
    attachCalls: 0, async closeTab(tab) { await tab.close(); }, scope: new Set(["crm", "onbase", "ucpath"]), detach: "detached", identity: "claim-one", lease: undefined, discards: 0 };
  const chrome: WorkflowBrowserChromium<FakeTab> = {
    profileDirectory: PROFILE,
    async launch() {
      let lost: () => void = () => undefined;
      const browser = { closed: false, crash() { lost(); } };
      launches.push(browser);
      return { openTab: async () => fakeTab(), async clearDuoState() {},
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
    async discard() { control.discards++; },
    closeTab: tab => control.closeTab(tab),
  };
  const server = serveWorkflowBrowser({ chrome, admission: { assertProfileRuntime() {} },
    config: { browser: { closeProofMs: 1_000 }, timeouts: { sessionAcquireMs: 5_000 } }, clock,
    scheduler: { schedule(at, run) { const entry = { at, run }; deadlines.add(entry); return { cancel() { deadlines.delete(entry); } }; } },
    leases: { get: () => control.lease }, duo: { identity: () => FINGERPRINT }, onFault: error => { faults.push(error); },
    authorize(workerId, system) {
      if (!["worker-one", "worker-two"].includes(workerId) || control.identity === undefined || (system !== undefined && !control.scope.has(system))) throw new Error("Shared browser effect is outside the worker's authority");
      return { config, identity: control.identity };
    } });
  const expire = (ms: number) => {
    clock.advanceMonotonic(ms);
    for (const deadline of [...deadlines]) if (deadline.at <= clock.monotonicMs()) { deadlines.delete(deadline); deadline.run(); }
  };
  return { server, control, launches, attachments, duo, faults, expire, navigationMs: config.timeouts.navigationMs };
}

/** One worker's IPC pair: frames are serialized and delivered on a later turn, as child.send does. */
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
  assert.equal((await worker.request({ type: "discard", profileDirectory: PROFILE })).kind, "workflow-browser-refused");
  assert.equal(host.control.discards, 0);
  host.control.identity = "claim-two";
  assert.equal((await worker.request({ type: "discard", profileDirectory: PROFILE })).kind, "workflow-browser-done");
  assert.equal(host.control.discards, 1);
  await host.server.close();
});

it("refuses a hung Duo broker stop as unproved at the close-proof deadline", async () => {
  const host = fakeHost(), worker = workerPipe(host.server);
  worker.raw();
  host.control.lease = lease();
  const opened = await worker.request(open("crm"));
  assert.ok(opened.kind === "workflow-browser-response");
  assert.equal((await worker.request({ type: "start-duo", attachment: opened.id, generation: GENERATION })).kind, "workflow-browser-done");
  host.control.stopDuo = () => new Promise(() => {});
  const stopping = worker.request({ type: "stop-duo", attachment: opened.id });
  while (host.duo[0]?.stops === 0) await settle();
  host.expire(1_000);
  const refused = await stopping;
  assert.ok(refused.kind === "workflow-browser-refused" && refused.reason === "closing-unproved");
});

it("keeps a second worker's UCPath open waiting past its acquisition deadline while the first worker holds the tab", async () => {
  const host = fakeHost(), first = workerPipe(host.server), second = workerPipe(host.server, "worker-two");
  first.raw();
  const held = await first.request(open("ucpath"));
  assert.ok(held.kind === "workflow-browser-response");
  let extensions = 0;
  const opening = second.client(() => undefined).open({ system: "ucpath", fingerprint: FINGERPRINT, browserMode: "headless", profileDirectory: PROFILE,
    signal: new AbortController().signal, timeoutMs: 1_000, waiting: () => { extensions++; } });
  for (let beat = 0; beat < 3; beat++) { await settleAll(); host.expire(5_000); }
  await settleAll();
  assert.ok(extensions >= 3, "each heartbeat extends the waiting worker's acquisition deadline");
  assert.equal(host.control.attachCalls, 1);
  assert.equal((await first.request({ type: "release", attachment: held.id, closeTab: false })).kind, "workflow-browser-done");
  while (host.control.attachCalls < 2) await settle();
  void opening.catch(() => undefined);
});
