import { expectedBrowserOwner } from "../../../support/helpers/browser-owner.js";
import assert from "node:assert/strict";
import { ChildProcess, type SpawnOptions } from "node:child_process";
import { setImmediate as nextTurn } from "node:timers/promises";
import { PassThrough } from "node:stream";
import { chromium, type Browser, type BrowserContext, type ConnectOverCDPTransport } from "playwright";
import { it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_BROWSER_LAUNCHER, BrowserLaunchUncertainError, chromiumProfileInUse, type OwnedBrowserProcess } from "../../../../src/backend/runtime/browser/native-browser.js";
import type { createSharedCdpPipe } from "../../../../src/backend/runtime/browser/shared-cdp-pipe.js";

function isPipeTransport(value: unknown): value is ConnectOverCDPTransport {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "send") === "function" && typeof Reflect.get(value, "close") === "function";
}

let child: ChildProcess;
const launches: { executable: string; args: readonly string[]; options: SpawnOptions }[] = [];
vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawn(executable: string, args: readonly string[], options: SpawnOptions) {
    launches.push({ executable, args, options });
    return child;
  } };
});

function syntheticBrowser() {
  const addInitScript = vi.fn(async () => undefined);
  const context = { addInitScript } as unknown as BrowserContext;
  const fakeBrowser = { contexts: () => [context], newBrowserCDPSession: async () => ({
    async send(method: string, input: unknown) { assert.equal(method, "Browser.setDownloadBehavior"); assert.deepEqual(input, { behavior: "deny" }); }, async detach() {},
  }) } as unknown as Browser;
  return { context, addInitScript, fakeBrowser };
}

it("delivers the frame tree before its execution context when shared CDP messages arrive together", async () => {
  child = new ChildProcess();
  const write = new PassThrough(), read = new PassThrough();
  Object.defineProperty(child, "stdio", { value: [null, null, null, write, read] });
  const connect = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(syntheticBrowser().fakeBrowser);
  const ids: number[] = [];
  write.on("data", (bytes: Buffer) => {
    ids.push(z.object({ id: z.number() }).parse(JSON.parse(bytes.toString().slice(0, -1))).id);
  });
  let pipe: ReturnType<typeof createSharedCdpPipe> | undefined;
  try {
    await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: "synthetic-owned-profile", extensionDirectory: "", headless: true,
      nativeOnly: true, acceptDownloads: false, downloadsPath: "synthetic-owned-profile", viewport: null, timeoutMs: 50,
      ownedProcess: () => {}, sharedPipe: value => { pipe = value; } });
    assert.ok(pipe);
    const events: object[] = [];
    const opening = pipe.attach({ targetId: "tab", cookieHost: () => "", deliver: value => events.push(value), disconnected() {} });
    read.write(JSON.stringify({ id: ids[0], result: { sessionId: "root" } }) + "\0");
    const attachment = await opening;
    const attached = { method: "Target.attachedToTarget", params: { sessionId: "page", waitingForDebugger: false,
      targetInfo: { type: "page", targetId: "tab", url: "about:blank" } } };
    read.write(JSON.stringify({ ...attached, sessionId: "root" }) + "\0");
    await nextTurn();
    attachment.send({ id: 1, method: "Page.getFrameTree", sessionId: "page" });
    attachment.send({ id: 2, method: "Runtime.enable", sessionId: "page" });
    const created = { method: "Runtime.executionContextCreated", sessionId: "page", params: {} };
    const response = { sessionId: "page", result: {} };
    read.write([{ ...response, id: ids[1] }, created, { ...response, id: ids[2] }].map(value => JSON.stringify(value) + "\0").join(""));
    await nextTurn();
    assert.deepEqual(events, [attached, { ...response, id: 1 }, created, { ...response, id: 2 }]);
  } finally {
    connect.mockRestore();
    write.destroy();
    read.destroy();
  }
});

it.each([["darwin", true], ["linux", true], ["win32", false]] as const)("gives the owned browser its own process group except on Windows (%s)", async (platform, detached) => {
  child = new ChildProcess();
  const write = new PassThrough(), read = new PassThrough();
  Object.defineProperty(child, "stdio", { value: [null, null, null, write, read] });
  const connect = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue(syntheticBrowser().fakeBrowser);
  const executable = vi.spyOn(chromium, "executablePath").mockReturnValue("synthetic-chromium");
  const actual = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: platform });
    await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: "synthetic-owned-profile", extensionDirectory: "", headless: true,
      nativeOnly: true, acceptDownloads: false, downloadsPath: "synthetic-owned-profile", viewport: null, timeoutMs: 50, ownedProcess: () => {} });
    assert.equal(launches.at(-1)?.options.detached, detached);
  } finally {
    Object.defineProperty(process, "platform", { value: actual });
    connect.mockRestore();
    executable.mockRestore();
    write.destroy();
    read.destroy();
  }
});

for (const stopped of [true, false]) it(`uses private pipes and requires positive child exit when stop is ${stopped ? "successful" : "refused"}`, async () => {
  child = new ChildProcess();
  const write = new PassThrough(), read = new PassThrough();
  Object.defineProperty(child, "stdio", { value: [null, null, null, write, read] });
  const kill = vi.spyOn(child, "kill").mockImplementation(signal => {
    assert.equal(signal, "SIGKILL");
    if (stopped) child.emit("exit", null, signal);
    return stopped;
  });
  const { context, addInitScript, fakeBrowser } = syntheticBrowser();
  let transport: ConnectOverCDPTransport | undefined;
  const connect = vi.spyOn(chromium, "connectOverCDP").mockImplementation(async value => {
    assert.ok(isPipeTransport(value)); transport = value; return fakeBrowser;
  });
  let owned: OwnedBrowserProcess | undefined;
  try {
    assert.equal(await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: "synthetic-owned-profile", extensionDirectory: "synthetic-extension",
      headless: false, acceptDownloads: false, downloadsPath: "synthetic-owned-profile", viewport: { width: 640, height: 720 }, timeoutMs: 50,
      ownedProcess: value => { owned = value; } }), context);
    assert.equal(addInitScript.mock.calls.length, 1);
    assert.ok(owned); assert.ok(transport);
    const launch = launches.at(-1); assert.ok(launch);
    assert.equal(launch.executable, chromium.executablePath());
    const owner = expectedBrowserOwner("synthetic-owned-profile");
    assert.deepEqual(launch.args.slice(0, owner.length + 2), ["--remote-debugging-pipe", ...owner, "--user-data-dir=synthetic-owned-profile"]);
    assert.ok(launch.args.includes("--no-sandbox"));
    assert.ok(launch.args.includes("--remote-debugging-pipe"));
    assert.ok(launch.args.includes("--no-startup-window"));
    assert.ok(!launch.args.some(value => value.startsWith("--remote-debugging-port")));
    assert.equal(owned.exited(), false);
    let exits = 0; owned.onExit(() => { exits++; });
    if (stopped) { await owned.stop(50); assert.equal(owned.exited(), true); assert.equal(exits, 1); }
    else { await assert.rejects(owned.stop(50), /DUO_SETUP_STOP_FAILED/); assert.equal(owned.exited(), false); assert.equal(exits, 0); }
    const observed: object[] = []; transport.onmessage = value => observed.push(value);
    const response = Buffer.from(JSON.stringify({ id: 1, result: { title: "Synthetic é" } }) + "\0");
    read.write(response.subarray(0, response.length - 4)); read.write(response.subarray(response.length - 4));
    await nextTurn();
    assert.deepEqual(observed, [{ id: 1, result: { title: "Synthetic é" } }]);
    const sent: string[] = []; write.on("data", (value: Buffer) => sent.push(value.toString("utf8")));
    transport.send({ id: 2, method: "Browser.getVersion" });
    assert.deepEqual(sent, ['{"id":2,"method":"Browser.getVersion"}\0']);
    const order: string[] = [];
    transport.onmessage = () => {
      order.push("message");
      queueMicrotask(() => order.push("processed"));
    };
    const closed = Promise.withResolvers<void>();
    transport.onclose = () => {
      order.push("close");
      closed.resolve();
    };
    read.write(Buffer.concat([response, response]));
    read.destroy();
    await closed.promise;
    assert.deepEqual(order, ["message", "processed", "message", "processed", "close"]);
  } finally { connect.mockRestore(); kill.mockRestore(); write.destroy(); read.destroy(); }
});

for (const outcome of ["exit-without-reply", "no-exit", "refused", "transport-failed"] as const) it(`ordinary shutdown sends Browser.close on the owned root pipe and requires positive exit (${outcome})`, async () => {
  child = new ChildProcess();
  const write = new PassThrough(), read = new PassThrough();
  Object.defineProperty(child, "stdio", { value: [null, null, null, write, read] });
  const kill = vi.spyOn(child, "kill").mockImplementation(() => assert.fail("ordinary shutdown must not force the child"));
  const sessionCalls: string[] = [];
  let exitDelivered = false;
  const deliverExit = () => { if (outcome === "exit-without-reply" && !exitDelivered) { exitDelivered = true; child.emit("exit", 0, null); } };
  const context = { browser: () => browser, addInitScript: async () => undefined } as unknown as BrowserContext;
  const browser = { isConnected: () => true, contexts: () => [context], newBrowserCDPSession: async () => ({
    async send(method: string) { sessionCalls.push(method); if (method === "Browser.close") { deliverExit(); await new Promise<never>(() => {}); } }, async detach() {},
  }) } as unknown as Browser;
  let transport: ConnectOverCDPTransport | undefined;
  const connect = vi.spyOn(chromium, "connectOverCDP").mockImplementation(async value => { assert.ok(isPipeTransport(value)); transport = value; return browser; });
  let process: OwnedBrowserProcess | undefined;
  try {
    await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: "synthetic-owned-profile", extensionDirectory: "synthetic-extension", headless: true,
      nativeOnly: true, acceptDownloads: false, downloadsPath: "synthetic-owned-profile", viewport: { width: 640, height: 720 }, timeoutMs: 50,
      ownedProcess: owned => { process = owned; } });
    assert.ok(process); assert.ok(transport);
    const forwarded: object[] = []; transport.onmessage = value => forwarded.push(value);
    const wire = z.strictObject({ id: z.number().int().min(-(2 ** 31)).max(2 ** 31 - 1).negative(), method: z.literal("Browser.close") });
    const sent: unknown[] = [];
    write.on("data", (value: Buffer) => {
      const raw: unknown = JSON.parse(value.toString("utf8").replace(/\0$/u, "")); sent.push(raw);
      const message = wire.safeParse(raw); if (!message.success) return;
      deliverExit();
      if (outcome === "refused") read.write(JSON.stringify({ id: message.data.id, error: { code: -32000, message: "synthetic refusal" } }) + "\0");
    });
    if (outcome === "transport-failed") write.destroy();
    const owned = process;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const stop = owned.stop(outcome === "refused" || outcome === "exit-without-reply" ? 2000 : 50, true);
      void stop.then(() => { settled = true; }, () => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === "exit-without-reply" || outcome === "refused") {
        assert.equal(settled, true, "settles on exit or refusal before advancing to the deadline");
      } else {
        await vi.advanceTimersByTimeAsync(50);
      }
      if (outcome === "exit-without-reply") {
        await stop.catch((error: unknown) => {
          throw new Error(`stop refused after exitDelivered=${String(exitDelivered)} exited=${String(owned.exited())}`, { cause: error });
        });
        assert.equal(exitDelivered, true);
      } else await assert.rejects(stop, /DUO_SETUP_STOP_FAILED/);
    } finally { vi.useRealTimers(); }
    assert.deepEqual(sessionCalls, ["Browser.setDownloadBehavior"]);
    assert.equal(sent.length, outcome === "transport-failed" ? 0 : 1);
    for (const message of sent) assert.equal(wire.safeParse(message).success, true, `invalid CDP close command ${JSON.stringify(message)}`);
    assert.equal(process.exited(), outcome === "exit-without-reply");
    await nextTurn();
    assert.deepEqual(forwarded, [], "the shutdown reply is never forwarded to Playwright");
    const args = launches.at(-1)?.args; assert.ok(args); assert.ok(args.includes("--disable-extensions")); assert.ok(args.includes("--use-mock-keychain"));
    assert.ok(args.includes("--no-sandbox"));
    assert.equal(args.some(arg => arg.startsWith("--load-extension=")), false);
  } finally { connect.mockRestore(); kill.mockRestore(); write.destroy(); read.destroy(); }
});

for (const exits of [false, true]) it(`classifies a busy profile only with bounded diagnostics and positive child exit (exit=${exits})`, async () => {
  child = new ChildProcess();
  const diagnostic = new PassThrough(), write = new PassThrough(), read = new PassThrough();
  Object.defineProperty(child, "stdio", { value: [null, null, diagnostic, write, read] });
  Object.defineProperty(child, "stderr", { value: diagnostic });
  const original = new Error("synthetic pipe closed");
  const connect = vi.spyOn(chromium, "connectOverCDP").mockImplementation(async () => {
    diagnostic.write("synthetic-private-path Failed to create a ProcessSingleton for your ");
    diagnostic.write("profile directory.");
    if (exits) { child.emit("exit", 21, null); child.emit("close", 21, null); }
    throw original;
  });
  let process: OwnedBrowserProcess | undefined;
  try {
    await assert.rejects(DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: "synthetic-owned-profile", extensionDirectory: "synthetic-extension", headless: true,
      nativeOnly: true, acceptDownloads: false, downloadsPath: "synthetic-owned-profile", viewport: { width: 640, height: 720 }, timeoutMs: 50,
      ownedProcess: owned => { process = owned; } }), error => {
      assert.equal(chromiumProfileInUse(error), exits);
      assert.ok(error instanceof Error); assert.doesNotMatch(error.message, /synthetic-private-path/);
      if (!exits) assert.ok(error instanceof BrowserLaunchUncertainError);
      return true;
    });
    assert.ok(process); assert.equal(process.exited(), exits);
  } finally { connect.mockRestore(); diagnostic.destroy(); write.destroy(); read.destroy(); }
});

it.each(["darwin", "linux"])("starts shared Chromium directly with the original debugging pipes on %s", async platform => {
  const actual = process.platform;
  child = new ChildProcess();
  const write = new PassThrough();
  const read = new PassThrough();
  Object.defineProperty(child, "stdio", { value: [null, null, null, write, read] });
  const before = launches.length;
  let owned: OwnedBrowserProcess | undefined;
  const executable = vi.spyOn(chromium, "executablePath").mockReturnValue("synthetic-chromium");
  const kill = vi.spyOn(child, "kill").mockImplementation(signal => {
    child.emit("exit", null, signal);
    return true;
  });
  const connect = vi.spyOn(chromium, "connectOverCDP").mockImplementation(async () => {
    assert.ok(owned);
    assert.equal(launches.length, before + 1);
    assert.equal(kill.mock.calls.length, 0);
    return syntheticBrowser().fakeBrowser;
  });
  try {
    const directory = "synthetic profile";
    const owner = expectedBrowserOwner(directory);
    Object.defineProperty(process, "platform", { value: platform });
    await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: directory, extensionDirectory: "", headless: true,
      nativeOnly: true, acceptDownloads: false, downloadsPath: directory, viewport: null, timeoutMs: 50,
      ownedProcess: value => { owned = value; }, sharedPipe() {} });
    const launch = launches.at(-1);
    assert.ok(launch && owned);
    assert.equal(launch.executable, "synthetic-chromium");
    assert.deepEqual(launch.args.slice(0, owner.length + 2), ["--remote-debugging-pipe", ...owner, `--user-data-dir=${directory}`]);
    assert.deepEqual(launch.options, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: false, detached: true });
    await owned.stop(50);
    assert.deepEqual(kill.mock.calls, [["SIGKILL"]]);
    assert.equal(owned.exited(), true);
  } finally {
    Object.defineProperty(process, "platform", { value: actual });
    connect.mockRestore();
    executable.mockRestore();
    write.destroy();
    read.destroy();
  }
});
