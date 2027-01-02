import assert from "node:assert/strict";
import { once } from "node:events";
import { closeSync, existsSync, writeFileSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { spawnBrowserProcess } from "../../../src/backend/runtime/browser/native-browser.js";
import type { createSharedCdpPipe } from "../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { startOwnedChild, ownWorkerChild } from "../helpers/owned-child.js";
import { jobRequest, ownJobs, profileId, startJobFixture, workerReply } from "../helpers/windows-job-request.js";

type Pipe = ReturnType<typeof createSharedCdpPipe>;
const [root, mode] = process.argv.slice(2);
assert.deepEqual(process.argv.slice(1), jobRequest(root, mode).args.slice(2));
assert.deepEqual(process.execArgv, ["--import", "tsx"]);
const jobs = ownJobs();

async function beforeByte() {
  const { spawnBrowserLauncher } = await import("../../../src/backend/runtime/browser/windows-browser.js");
  const child = spawnBrowserLauncher(process.execPath, jobRequest(root, "forbidden").args);
  jobs.add(ownWorkerChild(child));
  assert.ok(child.pid);
  writeFileSync(join(root, "stalled"), String(child.pid));
}

async function detachedTree() {
  const middle = await startOwnedChild({
    command: process.execPath, args: jobRequest(root, "middle").args, stdio: "ipc", readyMs: 8_000, stopMs: 100,
    async ready(child, signal) {
      const reply: unknown = await once(child, "message", { signal });
      const [pid] = z.tuple([z.int().positive(), z.undefined().optional()]).parse(reply);
      writeFileSync(join(root, "tree"), [process.pid, pid].join(","));
    },
  });
  jobs.add(middle.stop);
  const exit = once(middle.child, "exit", { signal: AbortSignal.timeout(2_000) });
  middle.child.send("exit");
  assert.equal((await exit)[0], 0);
  writeSync(4, Buffer.of(1));
  if (mode === "close-pipe") {
    closeSync(3);
    closeSync(4);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

async function stalledBrowser() {
  const browserMode = mode === "disconnect" ? "close-pipe" : "ignore-pipe";
  const { child, job } = spawnBrowserProcess(process.execPath, jobRequest(root, browserMode).args, true);
  const confirm = ownWorkerChild(child);
  jobs.add(async () => {
    job?.kill();
    await confirm();
    job?.reconcileExit();
  });
  const pipe = child.stdio[4];
  assert.ok(pipe instanceof Readable);
  const signal = AbortSignal.timeout(8_000);
  const disconnected = mode === "disconnect" ? once(pipe, "close", { signal }) : undefined;
  await Promise.race([
    once(pipe, "data", { signal }),
    once(child, "exit", { signal }).then(() => { throw new Error("browser fixture exited"); }),
  ]);
  if (mode !== "ignore-closed-pipe") {
    if (disconnected) await disconnected;
    assert.ok(child.pid && job);
    writeFileSync(join(root, "launcher"), String(child.pid));
    const command = once(process, "message", { signal });
    process.send?.("ready");
    await command;
    const exit = once(child, "exit", { signal });
    assert.ok(child.kill("SIGKILL"));
    await exit;
    assert.ok(job.closed());
    return;
  }
  pipe.destroy();
  child.stdio[3]?.destroy();
}

async function sharedBrowser() {
  const { chromium } = await import("playwright");
  const { DEFAULT_BROWSER_LAUNCHER } = await import("../../../src/backend/runtime/browser/native-browser.js");
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  assert.ok(existsSync(edge));
  chromium.executablePath = () => edge;
  let pipe: Pipe | undefined;
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({
    profileDirectory: join(root, "shared"), extensionDirectory: "", headless: true, nativeOnly: true,
    acceptDownloads: false, downloadsPath: root, viewport: null, timeoutMs: 8_000,
    ownedProcess: owned => jobs.add(() => owned.stop(2_000)), sharedPipe: shared => { pipe = shared; },
  });
  assert.ok(pipe);
  const { browserPeers, peer } = await import("../helpers/windows-browser-peer.js");
  const host = browserPeers(context, pipe, root, jobs);
  const first = await peer(host, jobs.start(root, "peer"), "worker-one");
  const second = await peer(host, jobs.start(root, "peer"), "worker-two");
  const exited = once(first.child, "exit", { signal: AbortSignal.timeout(2_000) });
  assert.ok(first.child.kill("SIGKILL"));
  await exited;
  await first.released;
  assert.equal(host.pages[0]?.isClosed(), true);
  assert.equal(host.pages[1]?.isClosed(), false);
  await second.use();
  const browser = context.browser();
  assert.ok(browser);
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  assert.ok(processInfo.some(info => info.type === "renderer"));
  assert.ok(processInfo.some(info => info.type === "browser"));
  writeFileSync(join(root, "tree"), [second.child.pid, ...processInfo.map(info => info.id)].join(","));
}

async function backend() {
  try {
    await once(process, "message", { signal: AbortSignal.timeout(8_000) });
    if (mode === "before-byte") await beforeByte();
    else if (["ignore-closed-pipe", "disconnect", "launcher"].includes(mode)) await stalledBrowser();
    else if (mode === "shared") await sharedBrowser();
    else {
      const worker = jobs.start(root, mode === "backend" ? "browser" : "stalled");
      if (mode === "backend") assert.equal(await workerReply(worker.child), "ready");
      else writeFileSync(join(root, "stalled"), String(worker.child.pid));
    }
    process.send?.("ready");
    await once(process, "disconnect");
  } finally {
    await jobs.stop();
  }
}

async function bundledBrowser() {
  assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, "0");
  const parentURL = pathToFileURL(join(root, "relay", "package.json")).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier, specifier === "playwright" ? { ...context, parentURL } : context);
    },
  });
  const { DEFAULT_BROWSER_LAUNCHER } = await import("../../../src/backend/runtime/browser/native-browser.js");
  const { chromium } = await import("playwright");
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({
    profileDirectory: join(root, "profile"), extensionDirectory: join(root, "extension"), headless: true,
    acceptDownloads: false, downloadsPath: root, viewport: null, timeoutMs: 7_000,
    ownedProcess: owned => jobs.add(() => owned.stop(2_000)),
  });
  await context.setOffline(true);
  const extension = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 5_000 });
  assert.ok(extension.url().endsWith("/src/workflow-background.js"));
  const browser = context.browser();
  assert.ok(browser);
  const session = await browser.newBrowserCDPSession();
  const command = await session.send("Browser.getBrowserCommandLine");
  assert.ok(command.arguments.includes("--enable-automation"));
  assert.equal(command.arguments[0], chromium.executablePath());
  assert.ok(command.arguments[0].startsWith(join(root, "relay", "node_modules", "playwright-core", ".local-browsers", "chromium-")));
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  const main = processInfo.filter(info => info.type === "browser");
  assert.equal(main.length, 1);
  writeFileSync(join(root, "browser-path"), command.arguments[0]);
  writeFileSync(join(root, "browser-pid"), String(main[0].id));
  process.send?.("ready");
  await once(process, "disconnect");
  await context.close();
}

async function workerTree() {
  if (mode !== "browser") await once(process, "message", { signal: AbortSignal.timeout(8_000) });
  const first = await startJobFixture();
  jobs.add(first.stop);
  const tree = [process.pid, first.child.pid];
  if (mode === "browser") {
    const { chromium } = await import("playwright");
    const server = await chromium.launchServer({ channel: "msedge", chromiumSandbox: true, headless: true });
    jobs.add(() => server.kill());
    const browser = await chromium.connect(server.wsEndpoint());
    const page = await browser.newPage();
    await page.setContent("<title>synthetic</title>");
    assert.equal(await page.title(), "synthetic");
    tree.push(server.process().pid);
  }
  writeFileSync(join(root, "tree"), tree.join(","));
  process.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null || Reflect.get(message, "kind") !== "worker-stop") throw new Error("expected stop");
    writeFileSync(join(root, "receipt"), mode === "cooperate" ? "closed" : "attempting");
    if (mode === "cooperate") process.exit(0);
  });
  process.send?.(mode === "browser" || mode === "loss" ? "ready" : { kind: "worker-ready", workerId: "person-lookup-worker-1", pid: process.pid, profileId,
    sessionGeneration: 3, browserSystems: [], activity: { state: "idle" } });
}

function targetId(reply: unknown) {
  assert.ok(reply && typeof reply === "object" && "result" in reply);
  const result = reply.result;
  assert.ok(result && typeof result === "object" && "targetInfo" in result);
  const info = result.targetInfo;
  assert.ok(info && typeof info === "object" && "targetId" in info && typeof info.targetId === "string");
  return info.targetId;
}

function answerBrowserMessage(message: unknown) {
  assert.ok(message && typeof message === "object" && "kind" in message);
  if (message.kind === "workflow-browser-response" && "outcome" in message) process.send?.({ kind: "fixture-answer", value: message.outcome });
  if (message.kind !== "workflow-browser-message" || !("message" in message)) return;
  process.send?.({ kind: "fixture-answer", value: targetId(message.message) });
}

if (["backend", "shared", "before-ready", "before-byte", "ignore-closed-pipe", "disconnect", "launcher"].includes(mode)) await backend();
else if (mode === "bundled") {
  try {
    await bundledBrowser();
  } finally {
    await jobs.stop();
  }
}
else if (mode === "forbidden") writeFileSync(join(root, "started"), "escaped");
else if (mode === "ignore-pipe" || mode === "close-pipe") await detachedTree();
else if (mode === "middle") {
  const first = await startJobFixture();
  jobs.add(first.stop);
  process.send?.(first.child.pid);
  await once(process, "message", { signal: AbortSignal.timeout(8_000) });
  process.exit(0);
} else if (mode === "idle" || mode === "peer") {
  const id = randomUUID();
  process.on("message", (message: unknown) => {
    if (mode === "idle" && message === "ping") {
      process.send?.("ready");
    } else if (message === "open") {
      process.send?.({ kind: "workflow-browser-request", id, operation: {
        type: "open", system: "crm", browserMode: "headless", fingerprint: "a".repeat(64), profileDirectory: root,
      } });
    } else if (message === "read") {
      process.send?.({ kind: "workflow-browser-send", attachment: id, command: { id: 1, method: "Target.getTargetInfo" } });
    } else answerBrowserMessage(message);
  });
  process.send?.("ready");
} else {
  try {
    await workerTree();
  } catch (error) {
    try {
      await jobs.stop();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "worker fixture cleanup failed", { cause: cleanup });
    }
    throw error;
  }
}
