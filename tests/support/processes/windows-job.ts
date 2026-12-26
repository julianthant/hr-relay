import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { BrowserContext } from "playwright";
import type { createSharedCdpPipe } from "../../../src/backend/runtime/browser/shared-cdp-pipe.js";
import { ownWorkerChild } from "../helpers/owned-child.js";
import { jobRequest, ownJobs, profileId, startJobFixture, workerReply } from "../helpers/windows-job-request.js";

type Pipe = ReturnType<typeof createSharedCdpPipe>;
const [root, mode] = process.argv.slice(2);
assert.deepEqual(process.argv.slice(1), jobRequest(root, mode).args.slice(2));
assert.deepEqual(process.execArgv, ["--import", "tsx"]);
const jobs = ownJobs();

async function peer(context: BrowserContext, pipe: Pipe) {
  const tab = await context.newPage();
  const session = await context.newCDPSession(tab);
  const { targetInfo } = await session.send("Target.getTargetInfo").finally(() => session.detach());
  const worker = jobs.start(root, "peer");
  const { child } = worker;
  assert.equal(await workerReply(child), "ready");
  const connection = await pipe.attach({ targetId: targetInfo.targetId, cookieHost: () => "",
    deliver: message => { if (child.connected) child.send(message); }, disconnected: () => undefined });
  const { workerCdpCommand } = await import("../../../src/backend/runtime/browser/shared-cdp-pipe.js");
  async function use() {
    const command = workerReply(child);
    child.send("read");
    const value = await command;
    assert.ok(value && typeof value === "object");
    const answer = workerReply(child);
    connection.send(workerCdpCommand(value));
    assert.equal(await answer, targetInfo.targetId);
  }
  await use();
  return { child, use, close: connection.close };
}

async function stalledBrowser() {
  const { spawnBrowserProcess } = await import("../../../src/backend/runtime/browser/native-browser.js");
  const { child, job } = spawnBrowserProcess(process.execPath, jobRequest(root, "ignore-pipe").args, true);
  const confirm = ownWorkerChild(child);
  jobs.add(async () => {
    job?.kill();
    await confirm();
    job?.reconcileExit();
  });
  const pipe = child.stdio[4];
  assert.ok(pipe instanceof Readable);
  const signal = AbortSignal.timeout(8_000);
  await Promise.race([
    once(pipe, "data", { signal }),
    once(child, "exit", { signal }).then(() => { throw new Error("browser fixture exited"); }),
  ]);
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
  const first = await peer(context, pipe);
  const second = await peer(context, pipe);
  const exited = once(first.child, "exit", { signal: AbortSignal.timeout(2_000) });
  assert.ok(first.child.kill("SIGKILL"));
  await exited;
  await first.close();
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
    if (mode === "ignore-closed-pipe") await stalledBrowser();
    else if (mode === "shared") await sharedBrowser();
    else {
      const worker = jobs.start(root, mode === "backend" ? "browser" : "stalled");
      if (mode === "backend") assert.equal(await workerReply(worker.child), "ready");
      else writeFileSync(join(root, "stalled"), String(worker.child.pid));
    }
    process.send?.("ready");
    await new Promise<void>(() => undefined);
  } finally {
    await jobs.stop();
  }
}

async function workerTree() {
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
  process.send?.(mode === "browser" ? "ready" : { kind: "worker-ready", workerId: "person-lookup-worker-1", pid: process.pid, profileId,
    sessionGeneration: 3, browserSystems: [], activity: { state: "idle" } });
}

if (["backend", "shared", "before-ready", "ignore-closed-pipe"].includes(mode)) await backend();
else if (mode === "ignore-pipe") {
  const first = await startJobFixture();
  jobs.add(first.stop);
  writeFileSync(join(root, "tree"), [process.pid, first.child.pid].join(","));
  writeSync(4, Buffer.of(1));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
} else if (mode === "idle" || mode === "peer") {
  process.on("message", (message: unknown) => {
    if (message === "read") process.send?.({ id: 1, method: "Target.getTargetInfo" });
    else {
      assert.ok(message && typeof message === "object" && "result" in message);
      const result = message.result;
      assert.ok(result && typeof result === "object" && "targetInfo" in result);
      const info = result.targetInfo;
      assert.ok(info && typeof info === "object" && "targetId" in info && typeof info.targetId === "string");
      process.send?.(info.targetId);
    }
  });
  process.send?.("ready");
} else {
  try {
    await workerTree();
  } catch (error) {
    await jobs.stop();
    throw error;
  }
}
