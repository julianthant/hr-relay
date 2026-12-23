import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "vitest";
import { sampleBenchProcesses } from "../../../../scripts/bench/profile-launch.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { credentialKeychainTestEnvironment } from "../../../support/helpers/credential-keychain-fake.js";
import { startOwnedChild } from "../../../support/helpers/owned-child.js";
import { scaledMs } from "../../../support/time-scale.js";

const moduleUrl = (path: string) => JSON.stringify(new URL(`../../../../${path}`, import.meta.url).href);
const SETTLE_MS = scaledMs(1_000);
const PARENT = `
  import { DEFAULT_BROWSER_LAUNCHER } from ${moduleUrl("src/backend/runtime/browser/native-browser.ts")};
  const directory = process.env.RELAY_TEST_BROWSER_PROFILE;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.stdout.write("received " + signal + "\\n"));
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({ profileDirectory: directory, headless: true, nativeOnly: true, extensionDirectory: "",
    acceptDownloads: false, downloadsPath: directory, viewport: null, timeoutMs: ${scaledMs(20_000)},
    ...(process.env.RELAY_TEST_BROWSER_KIND === "workflow" ? { ownedProcess: () => undefined } : {}) });
  process.stdin.on("data", async () => {
    const page = await context.newPage();
    process.stdout.write("page " + await page.evaluate(() => 6 * 7) + "\\n");
  });
  process.stdout.write("ready\\n");
`;

const COMMAND_PARENT = `
  import { randomUUID } from "node:crypto";
  import { setTimeout as delay } from "node:timers/promises";
  import { resolveConfigWithProvenance } from ${moduleUrl("src/backend/app/config/resolve.ts")};
  import { composeSelectedProfileStorage } from ${moduleUrl("src/backend/app/composition/profile-runtime.ts")};
  import { composeProfileActivity } from ${moduleUrl("src/backend/profiles/profile-runtime.ts")};
  import { CommandBrowserError, createCommandBrowserManager } from ${moduleUrl("src/backend/runtime/browser/command-browser.ts")};
  import { createTimeoutDeadlineScheduler } from ${moduleUrl("src/backend/runtime/scheduling/timeout-deadline-scheduler.ts")};
  import { initialSettingsFileRecord } from ${moduleUrl("src/models/config/settings.ts")};
  import { systemClock as clock } from ${moduleUrl("src/rules/time/clock.ts")};
  import { boundProfileCredentials, createBoundProfileFixture } from ${moduleUrl("tests/support/helpers/admission-fixture.ts")};
  import { protectedSecretSource } from ${moduleUrl("tests/support/helpers/protected-secret-source.ts")};
  const f = await createBoundProfileFixture({ workspace: process.env.RELAY_TEST_BROWSER_WORKSPACE });
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission,
    credentials: boundProfileCredentials(f.admission), clock, hostFacts: { primaryDisplay: null } });
  const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, { primaryDisplay: null }, clock,
    { stateRoot: f.stateRoot, artifactRoot: f.admission.artifactRoot }).config;
  const config = { ...resolved, features: { ...resolved.features, duoWebAuthn: false }, browser: { ...resolved.browser, headless: true } };
  const manager = createCommandBrowserManager({ admission: f.admission, leases: context.database.authority.duoCeremonyLeases,
    clock, scheduler: createTimeoutDeadlineScheduler(clock), recordEvidence: () => {} });
  const unexpected = () => { throw new Error("unexpected"); };
  const activity = composeProfileActivity({ admission: f.admission, database: context.database, clock,
    commandActivities: new Set([manager]), supervisor: { state: "not-constructed" },
    lifecycle: { read: unexpected, transition: unexpected, pause: unexpected } });
  const interrupted = new Promise(resolve => process.once("SIGINT", resolve));
  const command = manager.withBrowser({ commandId: randomUUID(), requestDigest: "a".repeat(64), config, signal: new AbortController().signal,
    assertCurrent: context.assertCurrent, protectedSecrets: protectedSecretSource({ ucpathUserId: "fixture-user", ucpathPassword: "fixture-password" }) },
  async browser => {
    process.stdout.write("ready\\n");
    await new Promise(resolve => browser.signal.addEventListener("abort", resolve, { once: true }));
    browser.assertCurrent();
  }).then(unexpected, error => { if (!(error instanceof CommandBrowserError)) throw error; });
  await Promise.race([interrupted, command]);
  activity.requestShutdown(f.admission.profileBinding.profileId);
  await activity.awaitCancellation();
  await command;
  process.stdout.write("browser closed\\n");
  await delay(${SETTLE_MS});
  process.stdout.write("stop finished\\n", () => process.exit(0));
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

async function startParent(script: string, env: NodeJS.ProcessEnv, expectedExit?: number | NodeJS.Signals) {
  let output = "";
  const { child, stop } = await startOwnedChild({
    command: process.execPath, args: ["--conditions=development", "--import", testProcessImport(), "--input-type=module", "--eval", script], env,
    readyMs: scaledMs(40_000), stopMs: scaledMs(5_000), skipTerm: true, ...(expectedExit === undefined ? {} : { expectedExit }),
    async ready(started, signal) {
      for (const stream of [started.stdout, started.stderr]) stream.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      while (!/^ready$/mu.test(output)) await delay(10, undefined, { signal });
    },
  });
  const { pid } = child;
  assert.ok(pid);
  return { child, pid, stop, output: () => output };
}

type Parent = Awaited<ReturnType<typeof startParent>>;

async function withBrowser(kind: "workflow" | "command", use: (parent: Parent, profileDirectory: string) => Promise<void>, expectedExit?: NodeJS.Signals) {
  const profileDirectory = realpathSync(mkdtempSync(join(tmpdir(), "relay-browser-signals-")));
  let parent: Parent | undefined;
  try {
    parent = await startParent(PARENT,
      { ...process.env, RELAY_TEST_BROWSER_PROFILE: profileDirectory, RELAY_TEST_BROWSER_KIND: kind }, expectedExit);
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

const SIGNALS = (["workflow", "command"] as const).flatMap(kind => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(signal => [kind, signal] as const));

it.skipIf(process.platform === "win32").each(SIGNALS)("keeps the %s browser usable when %s reaches its parent's process group", async (kind, signal) => {
  await withBrowser(kind, async ({ child, pid, output }, profileDirectory) => {
    process.kill(-pid, signal);
    await until(() => output().includes(`received ${signal}`), output);
    await delay(SETTLE_MS);
    assert.equal(child.exitCode, null, output());
    assert.notEqual((await browserPids(profileDirectory)).length, 0, "the browser is still running");
    child.stdin.write("page\n");
    await until(() => output().includes("page 42"), output);
  });
}, scaledMs(90_000));

it.skipIf(process.platform === "win32").each(["workflow", "command"] as const)("ends the %s browser when its parent is killed", async kind => {
  await withBrowser(kind, async ({ child }, profileDirectory) => {
    child.kill("SIGKILL");
    await browserGone(profileDirectory);
  }, "SIGKILL");
}, scaledMs(90_000));

it.skipIf(process.platform === "win32")("finishes Relay's own stop after SIGINT while a command browser is open", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-command-signals-")));
  let parent: Parent | undefined;
  try {
    parent = await startParent(COMMAND_PARENT, credentialKeychainTestEnvironment({ ...process.env, RELAY_TEST_BROWSER_WORKSPACE: workspace }), 0);
    const { child, pid, output } = parent;
    assert.notEqual((await browserPids(workspace)).length, 0);
    process.kill(-pid, "SIGINT");
    await until(() => child.exitCode !== null || child.signalCode !== null, output);
    assert.equal(child.exitCode, 0, output());
    assert.match(output(), /^browser closed\nstop finished$/mu);
    assert.deepEqual(await browserPids(workspace), []);
  } finally {
    try {
      await parent?.stop();
    } finally {
      await endBrowser(workspace);
      rmSync(workspace, { recursive: true, force: true });
    }
  }
}, scaledMs(90_000));
