import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { afterEach, expect, it, vi } from "vitest";
import { WORKER_PROCESS_MECHANIC_KEYS } from "../../../src/models/config/secrets.js";
import { credentialKeychainTestEnvironment, FakeKeyringEntry } from "../../support/helpers/credential-keychain-fake.js";

const fixture = vi.hoisted(() => {
  process.env.RELAY_RUNTIME_PROFILE = "development";
  return { home: "", keychain: [] as string[][], copiedKeys: false };
});
vi.mock("node:os", async original => {
  const os = await original<typeof import("node:os")>();
  return { ...os, userInfo: () => ({ ...os.userInfo(), homedir: fixture.home }) };
});
vi.mock("@napi-rs/keyring", async () => {
  const { FakeKeyringEntry } = await import("../../support/helpers/credential-keychain-fake.js");
  return { Entry: class {
    constructor(readonly service: string, readonly account: string) {}
    getPassword() {
      if (fixture.copiedKeys) return new FakeKeyringEntry(this.service, this.account).getPassword();
      fixture.keychain.push(["get", this.service, this.account]);
      return null;
    }
    setPassword(secret: string) {
      if (!fixture.copiedKeys) throw new Error("OS keychain write in a test");
      new FakeKeyringEntry(this.service, this.account).setPassword(secret);
    }
    deletePassword() { throw new Error("OS keychain delete in a test"); }
  } };
});
vi.mock("../../../src/backend/runtime/browser/onboarding-duo-provider.js", { spy: true });

const { composeDashboardApplication } = await import("../../../src/backend/app/composition/dashboard/compose.js");
const { applicationDataWorkspace, rebuildRuntimeIsolation, runtimeProfile } = await import("../../../src/backend/app/config/runtime-isolation.js");
const { acquireEntrypointAdmission } = await import("../../../src/backend/storage/admission/bootstrap-admission.js");
const { RuntimeLifetimeLock } = await import("../../../src/backend/storage/admission/lifetime-lock.js");
const { createCredentialKeyCustody } = await import("../../../src/backend/storage/configuration/credential-key-custody.js");
const { readPendingShutdownBackup } = await import("../../../src/backend/storage/maintenance/shutdown-backup-launch.js");
const { parseCurrentBackupManifest } = await import("../../../src/backend/storage/sqlite/backup-manifests.js");
const { verifyBackupBytesAtPath, verifyBackupLogFiles } = await import("../../../src/backend/storage/sqlite/backup-service.js");
const duo = await import("../../../src/backend/runtime/browser/onboarding-duo-provider.js");
const { runtimeProfiles } = await import("../../../src/models/config/define-runtime-isolation.js");

const { launchDashboard } = await import("../../../scripts/dev/dashboard.js");
const { readCopyWorkspace } = await import("../../../scripts/profiles/copy-signin.js");
const { copyDisposableProfile, rebindControlWorkspace } = await import("../../../scripts/verify/prelogin-rehearsal.js");
const { createBoundProfileFixture } = await import("../../support/helpers/admission-fixture.js");
const { activeState, holdAdmission, queueCopiedRuns, saveSettings } = await import("../../support/helpers/backend/copied-profile-settings.js");

const copySignin = { profile: "development" as const,
  credentials(): never { throw new Error("UCPath credentials read during composition"); },
  phone(): never { throw new Error("Duo approval during composition"); } };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.mocked(duo.createProfileOnboardingDuoProvider).mockClear(); });

function temporaryRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-copy-compose-")));
  roots.push(root);
  return root;
}

async function compose(workspace: string) {
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(workspace, name));
  const lifetime = await RuntimeLifetimeLock.acquire(runtimeProfiles.development.lockPort);
  try {
    const admission = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    try {
      mkdirSync(join(workspace, rebuildRuntimeIsolation.artifactRoot), { recursive: true, mode: 0o700 });
      return await composeDashboardApplication({ lifetimeLock: lifetime, admission, isolation: rebuildRuntimeIsolation, repoRoot: process.cwd(), env: {}, copySignin })
        .then(runtime => runtime.stop().then(() => "composed"), (error: unknown) => error instanceof Error ? error.message : String(error));
    } finally { admission.release(); }
  } finally { await lifetime.close(); }
}

it.skipIf(process.platform === "win32")("keeps the OS keychain and the real Duo provider in the development composition and refuses another workspace", async () => {
  fixture.home = temporaryRoot();
  expect(runtimeProfile).toBe("development");
  const ids = { installationId: "10000000-0000-4000-8000-000000000001", profileId: "10000000-0000-4000-8000-000000000002", keyId: "10000000-0000-4000-8000-000000000003" };
  createCredentialKeyCustody().assertAbsent(ids);
  expect(fixture.keychain).toEqual([["get", "Relay", `development:${ids.installationId}:${ids.profileId}`]]);

  const realDuo = new Error("real Duo provider selected");
  vi.mocked(duo.createProfileOnboardingDuoProvider).mockImplementation(() => { throw realDuo; });
  expect(await compose(join(temporaryRoot(), "Relay-development"))).toBe("copy-signin-target-refused");
  expect(duo.createProfileOnboardingDuoProvider).not.toHaveBeenCalled();

  expect(await compose(applicationDataWorkspace(undefined, "development"))).toBe(realDuo.message);
  expect(vi.mocked(duo.copySigninFixtureBrowser).mock.results).toEqual([{ type: "return", value: undefined }]);
  expect(vi.mocked(duo.createProfileOnboardingDuoProvider).mock.calls[0]?.[0].copySignin).toBe(copySignin);
});

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const credentials = {
  UCPATH_USERNAME: "fixturecopysigninalias@ucsd.edu",
  UCPATH_PASSWORD: "ucpath-password-sentinel",
};
const browsers = chromium.executablePath().split(`${sep}chromium-`)[0];
const sentinels = Object.values(credentials);

function leaks(text: string, root: string, envFile: string): string[] {
  const found = sentinels.filter(value => text.includes(value)).map(() => "output");
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && path !== envFile) {
        const bytes = readFileSync(path);
        found.push(...sentinels.filter(value => bytes.includes(value)).map(() => path));
      }
    }
  };
  walk(root);
  return found;
}

async function launch(root: string, workspace: string): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["--conditions=development", "--import", "tsx", "scripts/profiles/copy-signin.ts", "development", "--fixture-workspace", workspace], {
    cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: root, RELAY_RUNTIME_PROFILE: "development", PLAYWRIGHT_BROWSERS_PATH: browsers },
  });
  let output = "";
  let attached = false;
  child.stdout.on("data", chunk => {
    output += String(chunk);
    if (!attached && output.includes("attach: playwright-cli attach relay-development")) {
      attached = true;
      child.kill("SIGINT");
    }
  });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const code = await new Promise<number | null>(resolve => { child.on("close", resolve); });
  return { code, output };
}

it.skipIf(process.platform === "win32")("opens and reopens without submitting university credentials or leaking them to output or files", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-copy-signin-fixture-")));
  try {
    const envDirectory = join(root, ".config", "relay"), envFile = join(envDirectory, "operator-signin.env");
    const workspace = join(root, "Library", "Application Support", "Relay-development");
    mkdirSync(envDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const first = await launch(root, workspace);
    expect(first.output).toContain("attach: playwright-cli attach relay-development");
    expect(first.code).toBe(0);
    expect(existsSync(envFile)).toBe(false);
    writeFileSync(envFile, Object.entries(credentials).map(([name, value]) => `${name}="${value}"`).join("\n"), { mode: 0o600 });
    const { code, output } = await launch(root, workspace);
    expect(output).toContain("attach: playwright-cli attach relay-development");
    expect(code).toBe(0);
    expect(readdirSync(join(workspace, ".tracker", "fixture-keychain")).length).toBeGreaterThan(0);
    expect(existsSync(join(workspace, ".tracker", "fixture-sso-submission.json"))).toBe(false);
    expect(existsSync(join(workspace, ".tracker", "data", "browsers", "onboarding"))).toBe(false);
    const machine = join(workspace, rebuildRuntimeIsolation.stateRoot, "machine");
    expect(existsSync(join(machine, "profile-verifiers.json"))).toBe(false);
    expect(existsSync(join(machine, "profile-pepper"))).toBe(false);
    expect(leaks(first.output + output, root, envFile)).toEqual([]);
    const leakPath = join(workspace, "leak.txt");
    writeFileSync(leakPath, sentinels.join("\n"));
    expect(leaks(output + sentinels.join(" "), root, envFile).sort()).toEqual(["output", "output", leakPath, leakPath].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);

it("refuses a fixture workspace outside the temporary root before the owned backend starts", async () => {
  const parent = join(repositoryRoot, ".work");
  mkdirSync(parent, { recursive: true });
  const root = realpathSync(mkdtempSync(join(parent, "copy-signin-fixture-")));
  try {
    const workspace = join(root, "Relay-development");
    mkdirSync(workspace);
    const child = spawn(process.execPath, ["--conditions=development", "--import", "tsx", "scripts/profiles/copy-signin.ts", "development", "--fixture-workspace", workspace], {
      cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RELAY_RUNTIME_PROFILE: "development" },
    });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    expect(await new Promise<number | null>(resolve => { child.on("close", resolve); })).toBe(1);
    expect(output).toBe("copy-signin-target-refused\n");
    expect(readdirSync(workspace)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);

async function openCopy(root: string): Promise<{ status: number; state: string }> {
  const signals = new EventEmitter(), ready = Promise.withResolvers<string>();
  const finished = launchDashboard({ profile: "development", signals, frontendOwnerFile: join(root, "frontend-owner"),
    webArgs: ["--eval", "setInterval(() => undefined, 60_000)"],
    copySignin: { backendEntry: join(repositoryRoot, "scripts/profiles/copy-signin.ts"), skipQueuedRestore: true,
      ready: ready.resolve, phone() { throw new Error("Duo approval while opening a copy"); } } });
  let state: string;
  try {
    await Promise.race([ready.promise, finished.then(() => { throw new Error("copy stopped before it was ready"); })]);
    const origin = `http://127.0.0.1:${String(runtimeProfiles.development.backendPort)}`;
    state = await readCopyWorkspace(origin, AbortSignal.timeout(60_000)).then(opened => opened.state,
      (error: unknown) => error instanceof Error ? error.message : String(error));
  } finally { signals.emit("SIGTERM"); }
  return { status: await finished, state };
}

function stoppedLifetime(copy: string) {
  const log = join(copy, rebuildRuntimeIsolation.stateRoot, "logs", "shutdown-backup.log");
  return vi.waitFor(() => {
    if (readPendingShutdownBackup(copy) !== undefined) throw new Error(`shutdown backup pending\n${existsSync(log) ? readFileSync(log, "utf8") : ""}`);
    return RuntimeLifetimeLock.acquire(runtimeProfiles.development.lockPort);
  }, { timeout: 60_000, interval: 250 });
}

async function verifiedShutdownBackups(copy: string, profileId: string): Promise<number> {
  const directory = join(copy, rebuildRuntimeIsolation.stateRoot, "profiles", profileId, "backups", "authority");
  const names = readdirSync(directory).filter(name => name.endsWith(".shutdown.sqlite.manifest.json"));
  for (const name of names) {
    const manifest = parseCurrentBackupManifest(JSON.parse(readFileSync(join(directory, name), "utf8")));
    const path = join(directory, manifest.backupFileName);
    await verifyBackupBytesAtPath(path, manifest);
    await verifyBackupLogFiles(path, manifest);
  }
  return names.length;
}

function writeCopyPreload(root: string, copy: string): string {
  const preload = join(root, "copy-process-preload.mjs");
  writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { appendFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import os from "node:os";
    import threads from "node:worker_threads";
    const read = os.userInfo;
    os.userInfo = options => ({ ...read(options), homedir: ${JSON.stringify(fixture.home)} });
    const isolated = options => options?.env?.RELAY_DISPOSABLE_PROFILE_WORKSPACE !== ${JSON.stringify(copy)} ? options : { ...options,
      env: { ...options.env, NODE_OPTIONS: process.env.NODE_OPTIONS, RELAY_TEST_KEYCHAIN: process.env.RELAY_TEST_KEYCHAIN } };
    const { fork, spawn } = childProcess;
    childProcess.fork = (entry, args, options) => fork(entry, args, isolated(options));
    childProcess.spawn = (command, args, options) => spawn(command, args, isolated(options));
    threads.Worker = class extends threads.Worker {
      constructor(entry, options) { super(entry, isolated(options)); }
    };
    syncBuiltinESMExports();
    if (threads.isMainThread && process.argv.includes("finish-shutdown-backup")) appendFileSync(${JSON.stringify(join(root, "isolated-finishers"))}, "started\\n");
  `);
  return pathToFileURL(preload).href;
}

function isolateCopyProcesses(root: string, copy: string): void {
  const kept = new Set<string>([...WORKER_PROCESS_MECHANIC_KEYS, "NODE_ENV", "VITEST"]);
  for (const key of Object.keys(process.env)) if (!kept.has(key)) vi.stubEnv(key, undefined);
  const keychain = credentialKeychainTestEnvironment({});
  const environment = { ...keychain, NODE_OPTIONS: `${keychain.NODE_OPTIONS ?? ""} --import=${writeCopyPreload(root, copy)}`,
    HOME: fixture.home, PLAYWRIGHT_BROWSERS_PATH: browsers, RELAY_RUNTIME_PROFILE: "development", RELAY_DISPOSABLE_PROFILE_WORKSPACE: copy };
  for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
}

async function verifyStoppedCopy(copy: string, profileId: string, saved: ReturnType<typeof activeState>["saved"]): Promise<void> {
  const lifetime = await stoppedLifetime(copy);
  try {
    const machine = acquireEntrypointAdmission(copy, "exclusive", lifetime);
    try {
      const person = machine.profiles.admitProfile(profileId);
      try {
        const opened = activeState(person);
        expect(opened.paths.browserProfileRoot).toBe(join(person.stateRoot, "browsers"));
        expect(opened.saved).toEqual(saved);
        expect(opened.runs.map(run => [run.lifecycle.state, run.pause?.state, run.claimGeneration])).toEqual([["queued", "paused", 0], ["queued", "paused", 0]]);
      } finally { person.release(); }
    } finally { machine.release(); }
  } finally { await lifetime.close(); }
}

it.skipIf(process.platform === "win32")("opens and reopens a disposable copy whose active settings name the installed browser folder", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-copy-reopen-"))), copy = join(root, "copy");
  fixture.home = join(root, "home");
  fixture.copiedKeys = true;
  const installed = applicationDataWorkspace({ platform: "darwin", homeDirectory: fixture.home }, "development");
  for (const directory of [installed, copy]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const source = await createBoundProfileFixture({ workspace: installed });
  try {
    const { installationId, profileId } = source.admission.profileBinding;
    saveSettings(source.admission, {});
    queueCopiedRuns(source.admission);
    holdAdmission(source.admission);
    const before = activeState(source.admission);
    await source.closeController();
    const bytes = readFileSync(source.path);
    copyDisposableProfile(installed, copy, "tracker");
    rebindControlWorkspace(copy, copy);
    isolateCopyProcesses(root, copy);
    expect(process.env.NODE_OPTIONS).toContain("/credential-keychain-process-preload.mjs");
    expect(FakeKeyringEntry.snapshot().map(([account]) => account)).toContain(`Relay:development:${installationId}:${profileId}`);
    expect(process.env.RELAY_TEST_KEYCHAIN).toBe(JSON.stringify(FakeKeyringEntry.snapshot()));
    for (const [index, start] of ["first start", "reopen"].entries()) {
      expect(await openCopy(root), start).toEqual({ status: 0, state: "active" });
      await (await stoppedLifetime(copy)).close();
      expect(await verifiedShutdownBackups(copy, profileId), start).toBe(index + 1);
      expect(readFileSync(join(root, "isolated-finishers"), "utf8"), start).toBe("started\n".repeat(index + 1));
    }

    await verifyStoppedCopy(copy, profileId, before.saved);
    expect(before.paths.browserProfileRoot).toBe(join(source.stateRoot, "browsers"));
    expect(readFileSync(source.path).equals(bytes)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    fixture.copiedKeys = false;
    try { await (await stoppedLifetime(copy)).close(); }
    finally { await source.close(); }
  }
  rmSync(root, { recursive: true, force: true });
}, 300_000);
