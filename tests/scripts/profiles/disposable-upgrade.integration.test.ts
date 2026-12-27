import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, it, vi } from "vitest";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import * as launcher from "../../../scripts/dev/launcher-bind.js";
import * as rehearsal from "../../../scripts/verify/prelogin-rehearsal.js";
import * as launch from "../../../src/backend/app/config/launch-workspace.js";
import * as lifetime from "../../../src/backend/storage/admission/lifetime-lock.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../src/backend/storage/configuration/duo-signing.js";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";

const overrides = vi.hoisted(() => ({ kind: "" }));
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
let root: string, source: string;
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "upgrade-test-")));
  vi.mocked(tmpdir).mockReturnValue(root);
  const host = process.platform === "win32" ? { platform: "win32", localAppData: root } as const : { platform: "darwin", homeDirectory: root } as const;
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
    overrides.kind = "";
    vi.mocked(tmpdir).mockReset();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    rmSync(root, { recursive: true, force: true });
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
    assert.equal(readdirSync(root).some(name => name.startsWith("relay-upgrade-")), false);
    assert.equal(report.mock.calls.length, 0);
  } finally { await held.close(); }
});

it.each(["alias", "symlink", "malformed", "foreign", "marked", "nested"])("releases both locks without reporting a %s source", async kind => {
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
  await assert.rejects(copy());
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
