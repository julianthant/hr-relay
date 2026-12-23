import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "vitest";
import { sampleBenchProcesses } from "../../../../scripts/bench/profile-launch.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";
import { scaledMs } from "../../../support/time-scale.js";

const moduleUrl = (path: string) => JSON.stringify(new URL(`../../../../${path}`, import.meta.url).href);
const SETTLE_MS = scaledMs(1_000);
const PARENT = `
  import { DEFAULT_BROWSER_LAUNCHER } from ${moduleUrl("src/backend/runtime/browser/native-browser.ts")};
  const directory = process.env.RELAY_TEST_BROWSER_PROFILE;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.stdout.write("received " + signal + "\\n"));
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: directory, headless: true, nativeOnly: true, extensionDirectory: "",
    acceptDownloads: false, downloadsPath: directory, viewport: null, timeoutMs: ${scaledMs(20_000)}, ownedProcess: () => undefined });
  process.stdin.on("data", async () => {
    const page = await context.newPage();
    process.stdout.write("page " + await page.evaluate(() => 6 * 7) + "\\n");
  });
  process.stdout.write("ready\\n");
`;

async function browserPids(directory: string): Promise<number[]> {
  const { stdout } = await sampleBenchProcesses("/bin/ps", ["-axww", "-o", "pid=,command="],
    { timeout: scaledMs(5_000), maxBuffer: 32 * 1024 * 1024, signal: new AbortController().signal });
  return stdout.split("\n").filter(line => line.includes(`--user-data-dir=${directory}`)).map(line => Number.parseInt(line, 10));
}

async function until(holds: () => boolean | Promise<boolean>, what: () => string): Promise<void> {
  const deadline = performance.now() + scaledMs(15_000);
  while (!await holds()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what()}`);
    await delay(25);
  }
}

const browserGone = (directory: string) => until(async () => (await browserPids(directory)).length === 0, () => "the browser to end");

async function endBrowser(directory: string): Promise<void> {
  for (const pid of await browserPids(directory)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
  await browserGone(directory);
}

async function startParent(env: NodeJS.ProcessEnv, expectedExit?: NodeJS.Signals) {
  let output = "";
  const { child, stop } = await startOwnedChild({
    command: process.execPath, args: ["--conditions=development", "--import", testProcessImport(), "--input-type=module", "--eval", PARENT], env,
    readyMs: scaledMs(40_000), stopMs: scaledMs(5_000), skipTerm: true, ...(expectedExit === undefined ? {} : { expectedExit }),
    async ready(started, signal) {
      for (const stream of [started.stdout, started.stderr]) stream.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      while (!output.includes("ready")) await delay(10, undefined, { signal });
    },
  });
  const { pid } = child;
  assert.ok(pid);
  return { child, pid, stop, output: () => output };
}

type Parent = Awaited<ReturnType<typeof startParent>>;

async function withBrowser(use: (parent: Parent, profileDirectory: string) => Promise<void>, expectedExit?: NodeJS.Signals) {
  const profileDirectory = realpathSync(mkdtempSync(join(tmpdir(), "relay-browser-signals-")));
  let parent: Parent | undefined;
  try {
    parent = await startParent({ ...process.env, RELAY_TEST_BROWSER_PROFILE: profileDirectory }, expectedExit);
    assert.notEqual((await browserPids(profileDirectory)).length, 0);
    await use(parent, profileDirectory);
  } finally {
    try {
      await parent?.stop();
    } finally {
      await endBrowser(profileDirectory);
      rmSync(profileDirectory, { recursive: true, force: true });
    }
  }
}

it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("keeps the workflow browser usable when %s reaches its parent's process group", async signal => {
  await withBrowser(async ({ child, pid, output }, profileDirectory) => {
    process.kill(-pid, signal);
    await until(() => output().includes(`received ${signal}`), output);
    await delay(SETTLE_MS);
    assert.equal(child.exitCode, null, output());
    assert.notEqual((await browserPids(profileDirectory)).length, 0, "the browser is still running");
    child.stdin.write("page\n");
    await until(() => output().includes("page 42"), output);
  });
}, scaledMs(90_000));

it.skipIf(process.platform === "win32")("ends the workflow browser when its parent is killed", async () => {
  await withBrowser(async ({ child }, profileDirectory) => {
    child.kill("SIGKILL");
    await browserGone(profileDirectory);
  }, "SIGKILL");
}, scaledMs(90_000));
