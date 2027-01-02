import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, it, vi } from "vitest";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import * as launcher from "../../../scripts/dev/launcher-bind.js";
import { allocateBranch, writeRegistry } from "../../../scripts/profiles/branch-registry.js";
import * as rehearsal from "../../../scripts/verify/prelogin-rehearsal.js";
import * as launch from "../../../src/backend/app/config/launch-workspace.js";
import * as lifetime from "../../../src/backend/storage/admission/lifetime-lock.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../src/backend/storage/configuration/duo-signing.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV } from "../../../src/models/config/secrets.js";
import * as shutdown from "../../../src/backend/storage/maintenance/shutdown-backup-launch.js";

const overrides = vi.hoisted(() => ({ kind: "", inodeAlias: "", alternatePath: "" }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdtempSync: vi.fn(actual.mkdtempSync),
    realpathSync: new Proxy(actual.realpathSync, {
      apply(target, receiver, args) {
        if (overrides.inodeAlias && args[0] === overrides.inodeAlias) return overrides.alternatePath || overrides.inodeAlias;
        const resolved: unknown = Reflect.apply(target, receiver, args);
        assert.ok(typeof resolved === "string" || Buffer.isBuffer(resolved));
        return resolved;
      },
    }),
  };
});
vi.mock("../../../scripts/dev/dashboard.js", () => ({ runDevDashboard: vi.fn(async () => 7) }));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/backend/app/config/runtime-isolation.js")>(),
  applicationDataWorkspace: () => { throw new Error("unexpected workspace selection"); },
  copySigninFixtureWorkspace: () => overrides.kind === "fixture" ? "fixture" : undefined,
  get disposableProfileWorkspace() { return overrides.kind === "disposable" ? "copy" : undefined; },
}));
vi.mock("../../../src/backend/app/config/launch-workspace.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/backend/app/config/launch-workspace.js")>(),
  get runtimeBranch() { return overrides.kind === "branch" ? {} : undefined; },
}));
vi.mock("../../../src/models/config/secrets.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/models/config/secrets.js")>(),
  readSeededLaunch: () => overrides.kind === "seeded" ? "seed" : undefined,
}));
vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, tmpdir: vi.fn(actual.tmpdir) };
});

const bind = launcher.bindLauncherLock;
const acquire = lifetime.acquireRuntimeLifetimeLock;
const queue = join(".tracker", "data", "state.db");
const bytes = Buffer.from("queued\0shutdown-paused\0");
let sandbox: string, root: string, source: string;
let server: Awaited<ReturnType<typeof bind>>, lock: lifetime.RuntimeLifetimeLock | undefined;
let busyLauncher = 0, busyLifetime = 0;
const report = vi.fn<(line: string) => void>(() => {
  assert.ok(server && !server.listening && lock);
  assert.throws(() => lock?.assertHeld());
});
async function run(args: string[]) {
  const { runDisposableUpgrade } = await import("../../../scripts/profiles/disposable-upgrade.js");
  return runDisposableUpgrade(args, report);
}
const copy = () => run(["--copy-only"]);

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "upgrade-test-")));
  root = join(sandbox, "temporary");
  mkdirSync(root);
  vi.mocked(mkdtempSync).mockClear();
  vi.mocked(tmpdir).mockReturnValue(root);
  const host = process.platform === "win32" ? { platform: "win32", localAppData: sandbox } as const : { platform: "darwin", homeDirectory: sandbox } as const;
  vi.spyOn(launch, "currentApplicationDataHostFacts").mockReturnValue(host);
  source = launch.installedApplicationDataWorkspace(host, "development");
  for (const file of rehearsal.rehearsalControlFiles) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), JSON.stringify({ workspace: source, retained: file }));
  }
  writeFileSync(join(source, queue), bytes);
  vi.spyOn(launcher, "bindLauncherLock").mockImplementation(async port => {
    assert.equal(port, runtimeProfiles.development.launcherLockPort);
    server = await bind(busyLauncher);
    return server;
  });
  vi.spyOn(lifetime, "acquireRuntimeLifetimeLock").mockImplementation(async port => {
    assert.equal(port, runtimeProfiles.development.lockPort);
    assert.ok(server?.listening);
    lock = await acquire(busyLifetime);
    return lock;
  });
});

afterEach(() => {
  try {
    assert.ok(!server?.listening);
    if (lock) assert.throws(() => lock?.assertHeld());
  } finally {
    server = undefined;
    lock = undefined;
    busyLauncher = 0;
    busyLifetime = 0;
    vi.unstubAllEnvs();
    overrides.kind = "";
    overrides.inodeAlias = "";
    overrides.alternatePath = "";
    vi.mocked(tmpdir).mockReset();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

it("copies stopped tracker bytes under both locks and reports only the rebound clone without launching", async () => {
  const rebind = rehearsal.rebindControlWorkspace;
  vi.spyOn(rehearsal, "rebindControlWorkspace").mockImplementation((directory, workspace) => {
    assert.ok(server?.listening && lock);
    lock.assertHeld();
    assert.equal(report.mock.calls.length, 0);
    rebind(directory, workspace);
  });
  assert.equal(await copy(), 0);
  assert.equal(vi.mocked(rehearsal.rebindControlWorkspace).mock.calls.length, 1);
  const [folder] = readdirSync(root).filter(name => name.startsWith("relay-upgrade-"));
  const target = join(root, folder);
  assert.deepEqual(report.mock.calls, [[`Disposable profile: ${target}\n`]]);
  assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
  const marker = lstatSync(join(target, DISPOSABLE_PROFILE_CLONE_MARKER));
  assert.ok(marker.isFile() && marker.nlink === 1 && marker.size === 0);
  assert.deepEqual(readdirSync(source), [".tracker"]);
  for (const file of rehearsal.rehearsalControlFiles) {
    assert.equal(readFileSync(join(source, file), "utf8"), JSON.stringify({ workspace: source, retained: file }));
    assert.deepEqual(JSON.parse(readFileSync(join(target, file), "utf8")), { workspace: target, retained: file });
  }
  for (const directory of [source, target]) assert.deepEqual(readFileSync(join(directory, queue)), bytes);
});

it.each(["launcher", "lifetime"])("refuses a busy %s before allocating a copy", async kind => {
  const held = await acquire(0);
  try {
    if (kind === "launcher") busyLauncher = held.port;
    else busyLifetime = held.port;
    await assert.rejects(copy(), kind === "launcher" ? /launcher/u : lifetime.RuntimeAlreadyRunningError);
    assert.equal(server !== undefined, kind === "lifetime");
    assert.equal(vi.mocked(mkdtempSync).mock.calls.length, 0);
    assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
    assert.equal(readdirSync(root).some(name => name.startsWith("relay-upgrade-")), false);
    assert.equal(report.mock.calls.length, 0);
  } finally { await held.close(); }
});

it.each(["alias", "symlink", "malformed", "foreign", "marked", "nested"] as const)("releases both locks without reporting a %s source", async kind => {
  const file = join(source, rehearsal.rehearsalControlFiles[2]);
  if (kind === "alias") {
    renameSync(source, join(root, "actual"));
    symlinkSync(join(root, "actual"), source, "junction");
  }
  if (kind === "symlink") symlinkSync(dirname(file), join(source, ".tracker", "alias"), "junction");
  if (kind === "malformed") writeFileSync(file, "{");
  if (kind === "foreign") writeFileSync(file, JSON.stringify({ workspace: root }));
  if (kind === "marked") writeFileSync(join(source, DISPOSABLE_PROFILE_CLONE_MARKER), "");
  if (kind === "nested") vi.mocked(tmpdir).mockReturnValue(source);
  const before = readdirSync(source);
  const reason = {
    alias: "disposable-upgrade-source-refused", marked: "disposable-upgrade-source-refused",
    malformed: "disposable-upgrade-control-refused", foreign: "disposable-upgrade-control-refused",
    symlink: "profile-clone-source-symlink", nested: "disposable-profile-overlaps-installed-profile",
  };
  await assert.rejects(copy(), { message: reason[kind] });
  assert.ok(server && lock);
  assert.deepEqual(readdirSync(source), before);
  assert.deepEqual(readFileSync(join(source, queue)), bytes);
  assert.equal(report.mock.calls.length, 0);
  assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
});

it("releases both locks and removes the incomplete copy when rebind fails", async () => {
  vi.spyOn(rehearsal, "rebindControlWorkspace").mockImplementation(() => { throw new Error("rebind failed"); });
  await assert.rejects(copy(), /rebind failed/u);
  assert.ok(server && lock);
  assert.equal(readdirSync(root).some(name => name.startsWith("relay-upgrade-")), false);
  assert.equal(report.mock.calls.length, 0);
  assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
});

it.each(["branch", "fixture", "disposable", "seeded"])("rejects the %s workspace override", async kind => {
  overrides.kind = kind;
  await assert.rejects(copy(), /source-refused/u);
  assert.equal(report.mock.calls.length, 0);
});

it.each(["--copy", "--copy-only=true", "--copy-only --copy-only", "--source elsewhere", "development", "--"])("refuses arguments %s", async args => {
  await assert.rejects(run(args.split(" ")), /Usage/u);
  assert.equal(report.mock.calls.length, 0);
  assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
});

async function refusedBeforeCopy(message: string) {
  await assert.rejects(copy(), { message });
  assert.ok(server && lock);
  assert.equal(vi.mocked(mkdtempSync).mock.calls.length, 0);
  assert.equal(report.mock.calls.length, 0);
  assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
}

it.each(["production", "staging", "development", "branches"] as const)("rejects temporary descendants of %s before allocation", async profile => {
  const host = launch.currentApplicationDataHostFacts();
  const installed = profile === "branches" ? launch.branchProfilesRoot(host) : launch.installedApplicationDataWorkspace(host, profile);
  const nested = join(installed, "nested", "temporary");
  mkdirSync(nested, { recursive: true });
  vi.mocked(tmpdir).mockReturnValue(nested);
  await refusedBeforeCopy("disposable-profile-overlaps-installed-profile");
});

it.each(["staging", "branches", "registered", "inode", "ancestor"] as const)("refuses a reverse %s alias before inspecting Development state", async kind => {
  const host = launch.currentApplicationDataHostFacts();
  const branches = launch.branchProfilesRoot(host);
  let alias = launch.installedApplicationDataWorkspace(host, "staging");
  if (kind === "branches") alias = branches;
  if (kind === "registered") {
    const row = allocateBranch("fix/copy", []);
    mkdirSync(branches);
    writeRegistry(branches, [row]);
    alias = join(branches, row.binding.folder);
  }
  symlinkSync(kind === "ancestor" ? dirname(source) : source, alias, "junction");
  const inodeOnly = kind === "inode" || kind === "ancestor";
  if (inodeOnly) overrides.inodeAlias = alias;
  const inspect = vi.spyOn(shutdown, "readPendingShutdownBackup");
  const clone = vi.spyOn(rehearsal, "copyDisposableProfile");
  await refusedBeforeCopy(inodeOnly ? "disposable-profile-aliases-installed-profile" : "disposable-profile-overlaps-installed-profile");
  assert.equal(inspect.mock.calls.length, 0);
  assert.equal(clone.mock.calls.length, 0);
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(readFileSync(join(source, queue)), bytes);
});

function registerAlias(target: string) {
  const branches = launch.branchProfilesRoot(launch.currentApplicationDataHostFacts());
  const row = allocateBranch("fix/copy", []);
  mkdirSync(branches);
  writeRegistry(branches, [row]);
  const alias = join(branches, row.binding.folder);
  symlinkSync(target, alias, "junction");
  return alias;
}

function aliasDescendant(workspace: string, relative: string, protectedRoot: string) {
  const alternate = join(sandbox, "alternate");
  symlinkSync(workspace, alternate, "junction");
  overrides.inodeAlias = protectedRoot;
  overrides.alternatePath = join(alternate, relative);
}

it.each(["registered", "production", "temporary branches"] as const)("refuses a differently spelled %s descendant before pending inspection", async kind => {
  const host = launch.currentApplicationDataHostFacts();
  const temporary = kind === "temporary branches";
  const workspace = temporary ? root : source;
  const relative = temporary ? "nested" : join(".tracker", "data");
  const child = join(workspace, relative);
  if (temporary) mkdirSync(child);
  if (kind === "registered") aliasDescendant(source, relative, registerAlias(child));
  else {
    const installed = temporary ? launch.branchProfilesRoot(host) : launch.installedApplicationDataWorkspace(host, "production");
    symlinkSync(child, installed, "junction");
    aliasDescendant(workspace, relative, installed);
  }
  const inspect = vi.spyOn(shutdown, "readPendingShutdownBackup");
  const clone = vi.spyOn(rehearsal, "copyDisposableProfile");
  await refusedBeforeCopy("disposable-profile-aliases-installed-profile");
  assert.equal(inspect.mock.calls.length, 0);
  assert.equal(clone.mock.calls.length, 0);
  assert.deepEqual(readdirSync(root), temporary ? ["nested"] : []);
  assert.deepEqual(readFileSync(join(source, queue)), bytes);
});

it("refuses a differently spelled registered descendant when reopening a fresh copy", async () => {
  assert.equal(await copy(), 0);
  const [folder] = readdirSync(root);
  const target = join(root, folder);
  const relative = join(".tracker", "data");
  aliasDescendant(target, relative, registerAlias(join(target, relative)));
  const { assertDisposableDirectory } = await import("../../../src/backend/app/config/runtime-isolation.js");
  const host = launch.currentApplicationDataHostFacts();
  assertDisposableDirectory(root, host, "temporary");
  assert.throws(() => assertDisposableDirectory(target, host), { message: "disposable-profile-aliases-installed-profile" });
  assert.deepEqual(readFileSync(join(target, queue)), bytes);
  assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
});

it.each(["temporary", "ancestor", "inode", "ancestor inode"] as const)("rejects a registered %s alias before reading pending state and on admission", async kind => {
  const temporary = join(root, "temporary");
  mkdirSync(temporary);
  vi.mocked(tmpdir).mockReturnValue(temporary);
  const alias = registerAlias(kind.startsWith("ancestor") ? root : temporary);
  const inodeOnly = kind.endsWith("inode");
  if (inodeOnly) overrides.inodeAlias = alias;
  const message = inodeOnly ? "disposable-profile-aliases-installed-profile" : "disposable-profile-overlaps-installed-profile";
  const inspect = vi.spyOn(shutdown, "readPendingShutdownBackup");
  const clone = vi.spyOn(rehearsal, "copyDisposableProfile");
  await refusedBeforeCopy(message);
  assert.equal(inspect.mock.calls.length, 0);
  assert.equal(clone.mock.calls.length, 0);
  assert.deepEqual(readdirSync(temporary), []);
  assert.deepEqual(readFileSync(join(source, queue)), bytes);
  const { assertDisposableDirectory } = await import("../../../src/backend/app/config/runtime-isolation.js");
  assert.throws(() => assertDisposableDirectory(temporary, launch.currentApplicationDataHostFacts()), { message });
});

it("admits a fresh sibling of registered storage but refuses a workspace containing it", async () => {
  const child = join(root, "registered");
  mkdirSync(child);
  registerAlias(child);
  assert.equal(await copy(), 0);
  const [folder] = readdirSync(root).filter(name => name.startsWith("relay-upgrade-"));
  const target = join(root, folder);
  const { assertDisposableDirectory } = await import("../../../src/backend/app/config/runtime-isolation.js");
  const host = launch.currentApplicationDataHostFacts();
  assertDisposableDirectory(target, host);
  assert.throws(() => assertDisposableDirectory(root, host), { message: "disposable-profile-overlaps-installed-profile" });
  assert.deepEqual(readFileSync(join(target, queue)), bytes);
  assert.deepEqual(readdirSync(child), []);
  assert.deepEqual(report.mock.calls, [[`Disposable profile: ${target}\n`]]);
  assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
});

it.each(["temporary", "installed", "inode", "ancestor"] as const)("rejects a %s alias before allocating a copy", async kind => {
  const installed = launch.installedApplicationDataWorkspace(launch.currentApplicationDataHostFacts(), "staging");
  const nested = join(root, "nested");
  mkdirSync(nested);
  vi.mocked(tmpdir).mockReturnValue(nested);
  if (kind === "temporary") {
    symlinkSync(source, join(nested, "alias"), "junction");
    vi.mocked(tmpdir).mockReturnValue(join(nested, "alias"));
  } else if (kind === "ancestor") {
    vi.mocked(tmpdir).mockReturnValue(dirname(source));
  } else {
    symlinkSync(root, installed, "junction");
    if (kind === "inode") overrides.inodeAlias = installed;
  }
  await refusedBeforeCopy(kind === "inode" ? "disposable-profile-aliases-installed-profile" : "disposable-profile-overlaps-installed-profile");
});

it.each(["detached", "stopping", "malformed", "directory"])("refuses %s shutdown state under both locks before allocating", async kind => {
  const pending = join(source, ".tracker", "data", "shutdown-backup.pending.json");
  if (kind === "directory") mkdirSync(pending);
  else if (kind === "malformed") writeFileSync(pending, "{");
  else writeFileSync(pending, JSON.stringify({ people: [randomUUID()], stopping: kind === "stopping" || undefined }));
  const read = shutdown.readPendingShutdownBackup;
  let held = false;
  const inspect = vi.spyOn(shutdown, "readPendingShutdownBackup").mockImplementation(workspace => {
    assert.equal(workspace, source);
    assert.ok(server?.listening && lock);
    lock.assertHeld();
    held = true;
    return read(workspace);
  });
  const invalid = kind === "directory" || kind === "malformed";
  await refusedBeforeCopy(invalid ? "disposable-upgrade-shutdown-unknown" : "disposable-upgrade-backup-pending");
  assert.equal(inspect.mock.calls.length, 1);
  assert.ok(held);
  assert.equal(lstatSync(pending).isDirectory(), kind === "directory");
});

it.each([".tracker", join(".tracker", "data")])("refuses a linked %s before reading shutdown state", async relative => {
  const directory = join(source, relative);
  const target = join(sandbox, "linked");
  renameSync(directory, target);
  symlinkSync(target, directory, "junction");
  const inspect = vi.spyOn(shutdown, "readPendingShutdownBackup");
  await refusedBeforeCopy("disposable-upgrade-source-refused");
  assert.equal(inspect.mock.calls.length, 0);
});

it.each([
  ["missing", "ENOENT"],
  ["private", "disposable-upgrade-failed"],
  ["backup", "disposable-upgrade-backup-pending"],
  ["control", "disposable-upgrade-control-refused"],
  ["target", "disposable-profile-overlaps-installed-profile"],
  ["launcher", "dashboard launcher already running"],
  ["lifetime", "RUNTIME_ALREADY_RUNNING"],
] as const)("prints only the safe CLI failure for %s", async (kind, expected) => {
  const { disposableUpgradeCli } = await import("../../../scripts/profiles/disposable-upgrade.js");
  const error = vi.fn<(line: string) => void>();
  if (kind === "missing") renameSync(source, join(sandbox, "missing"));
  if (kind === "private") vi.spyOn(rehearsal, "rebindControlWorkspace").mockImplementation(() => { throw new Error(source); });
  if (kind === "backup") writeFileSync(join(source, ".tracker", "data", "shutdown-backup.pending.json"), JSON.stringify({ people: [randomUUID()] }));
  if (kind === "control") writeFileSync(join(source, rehearsal.rehearsalControlFiles[0]), "{");
  if (kind === "target") vi.mocked(tmpdir).mockReturnValue(source);
  const held = await acquire(0);
  try {
    if (kind === "launcher") busyLauncher = held.port;
    if (kind === "lifetime") busyLifetime = held.port;
    assert.equal(await disposableUpgradeCli(["--copy-only"], report, error), 1);
    assert.deepEqual(error.mock.calls, [[expected + "\n"]]);
    assert.equal(report.mock.calls.length, 0);
    assert.equal(vi.mocked(runDevDashboard).mock.calls.length, 0);
    assert.deepEqual(readdirSync(root), []);
  } finally { await held.close(); }
});

it("launches the ordinary backend once after releasing both locks and returns its exit code", async () => {
  const { disposableUpgradeCli } = await import("../../../scripts/profiles/disposable-upgrade.js");
  const error = vi.fn<(line: string) => void>();
  vi.stubEnv(DISPOSABLE_PROFILE_WORKSPACE_ENV, undefined);
  assert.equal(await disposableUpgradeCli([], report, error), 7);
  const [folder] = readdirSync(root);
  const target = join(root, folder);
  assert.deepEqual(error.mock.calls, []);
  assert.deepEqual(report.mock.calls, [[`Disposable profile: ${target}\n`]]);
  assert.equal(process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV], target);
  assert.deepEqual(vi.mocked(runDevDashboard).mock.calls, [[{ mode: "backend", profile: "development", frontendOwnerFile: join(target, "frontend-owner") }]]);
  assert.ok(report.mock.invocationCallOrder[0] < vi.mocked(runDevDashboard).mock.invocationCallOrder[0]);
});
