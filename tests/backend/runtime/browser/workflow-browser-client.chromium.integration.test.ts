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
import { BrowserHostResponse } from "../../../../src/backend/runtime/browser/workflow-browser-messages.js";
import { DUO_COOKIE_DOMAIN } from "../../../../src/backend/runtime/browser/workflow-browser-chromium.js";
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
  // A new tab's initial about:blank can leave evaluate waiting forever for its main-world context; a committed navigation provides one.
  await other.goto("about:blank");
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
  await submitPinnedUcsdSsoCredentials(page, async () => ({ userId: "synthetic-user", password: input.password }), () => {},
    { timeout: 10000, path: "/tritON/profile/SAML2/Redirect/SSO" });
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

it("removes only Duo's cookies through the pipe's private channel, so the dashboard's protocol diagnostics never carry a cookie", async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), "relay-shared-duo-cookies-"));
  const DUO = `synthetic-duo-${randomUUID()}`;
  let owned: OwnedBrowserProcess | undefined;
  try {
    const chrome = await launchSharedChromium(profileDirectory);
    owned = chrome.owned;
    await chrome.host.addCookies([{ name: "duo-domain", value: DUO, domain: ".duosecurity.com", path: "/", secure: true, sameSite: "None" },
      { name: "duo-host", value: DUO, url: "https://api-synthetic.duosecurity.com/" }, { name: "lookalike", value: SESSION, domain: "notduosecurity.com", path: "/" },
      { name: "other-system", value: SESSION, url: "https://other.example/" }]);
    // Every frame the dashboard's own Playwright session receives, which is all its protocol logger can print.
    const frames: string[] = [], receive = chrome.pipe.host.onmessage;
    chrome.pipe.host.onmessage = message => { frames.push(JSON.stringify(message)); receive?.(message); };
    await chrome.pipe.deleteCookies(DUO_COOKIE_DOMAIN);
    assert.deepEqual(frames.filter(frame => frame.includes(DUO) || frame.includes(SESSION)), [], "no cookie reached the dashboard session");
    assert.deepEqual((await chrome.host.cookies()).map(cookie => cookie.name).sort(), ["lookalike", "other-system"]);
    assert.ok(frames.some(frame => frame.includes(SESSION)), "the tap sees cookies the dashboard session itself reads");
    chrome.pipe.host.onmessage = receive;
  } finally {
    if (owned !== undefined) await owned.stop(scaledMs(5_000), true);
    rmSync(profileDirectory, { recursive: true, force: true });
  }
});
