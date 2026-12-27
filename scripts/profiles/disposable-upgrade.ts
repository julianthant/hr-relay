import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../src/backend/storage/configuration/duo-signing.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, readSeededLaunch } from "../../src/models/config/secrets.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";

const usage = "Usage: tsx scripts/profiles/disposable-upgrade.ts [--copy-only]";
const profile = "development";
const ports = runtimeProfiles[profile];

function readControl(path: string): unknown {
  const text = readFileSync(path, "utf8");
  try { return JSON.parse(text); }
  catch { throw new Error("disposable-upgrade-control-refused"); }
}

async function copyStoppedProfile(): Promise<string> {
  const { currentApplicationDataHostFacts, installedApplicationDataWorkspace } = await import("../../src/backend/app/config/launch-workspace.js");
  const { assertDisposableDirectory } = await import("../../src/backend/app/config/runtime-isolation.js");
  const { readPendingShutdownBackup } = await import("../../src/backend/storage/maintenance/shutdown-backup-launch.js");
  const { copyDisposableProfile, rebindControlWorkspace, rehearsalControlFiles } = await import("../verify/prelogin-rehearsal.js");
  const host = currentApplicationDataHostFacts();
  const source = installedApplicationDataWorkspace(host, profile);
  const installed = lstatSync(source, { bigint: true });
  if (!installed.isDirectory() || realpathSync(source) !== source
    || lstatSync(join(source, DISPOSABLE_PROFILE_CLONE_MARKER), { throwIfNoEntry: false }) !== undefined) {
    throw new Error("disposable-upgrade-source-refused");
  }
  const temporary = realpathSync(tmpdir());
  assertDisposableDirectory(temporary, host);
  for (const directory of [join(source, ".tracker"), join(source, ".tracker", "data")]) {
    if (!lstatSync(directory).isDirectory()) throw new Error("disposable-upgrade-source-refused");
  }
  let pending: ReadonlySet<string> | undefined;
  try { pending = readPendingShutdownBackup(source); }
  catch (cause) { throw new Error("disposable-upgrade-shutdown-unknown", { cause }); }
  if (pending !== undefined) throw new Error("disposable-upgrade-backup-pending");
  const control = z.looseObject({ workspace: z.literal(source) });
  const workspace = mkdtempSync(join(temporary, "relay-upgrade-"));
  try {
    copyDisposableProfile(source, workspace, "tracker");
    for (const file of rehearsalControlFiles) {
      const record = readControl(join(workspace, file));
      if (!control.safeParse(record).success) throw new Error("disposable-upgrade-control-refused");
    }
    rebindControlWorkspace(workspace, workspace);
    return workspace;
  } catch (error) {
    rmSync(workspace, { recursive: true });
    throw error;
  }
}

async function prepareCopy(): Promise<string> {
  const { bindLauncherLock, closeServer } = await import("../dev/launcher-bind.js");
  const { acquireRuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
  const launcher = await bindLauncherLock(ports.launcherLockPort);
  if (launcher === undefined) throw new Error("dashboard launcher already running");
  try {
    const lock = await acquireRuntimeLifetimeLock(ports.lockPort);
    try { return await copyStoppedProfile(); }
    finally { await lock.close(); }
  } finally { await closeServer(launcher); }
}

export async function runDisposableUpgrade(args: readonly string[], write: (line: string) => void): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--copy-only")) {
    throw new Error(usage);
  }
  const { runtimeBranch } = await import("../../src/backend/app/config/launch-workspace.js");
  const { copySigninFixtureWorkspace, disposableProfileWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
  if (runtimeBranch !== undefined || disposableProfileWorkspace !== undefined || copySigninFixtureWorkspace() !== undefined || readSeededLaunch() !== undefined) {
    throw new Error("disposable-upgrade-source-refused");
  }
  const workspace = await prepareCopy();
  write(`Disposable profile: ${workspace}\n`);
  if (args.length === 1) return 0;
  const { runDevDashboard } = await import("../dev/dashboard.js");
  process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV] = workspace;
  return runDevDashboard({ mode: "backend", profile, frontendOwnerFile: join(workspace, "frontend-owner") });
}

const publicFailures = new Set([
  usage, "dashboard launcher already running", "disposable-upgrade-source-refused", "disposable-upgrade-control-refused",
  "disposable-upgrade-shutdown-unknown", "disposable-upgrade-backup-pending", "disposable-profile-directory-refused",
  "disposable-profile-overlaps-installed-profile", "disposable-profile-aliases-installed-profile", "disposable-profile-workspace-refused",
  "profile-clone-source-symlink", "profile-clone-target-refused", "prelogin-control-outside-copy", "prelogin-control-symlink",
]);

function failureMessage(error: unknown): string {
  if (error instanceof Error) {
    if (publicFailures.has(error.message)) return error.message;
    if ("code" in error && typeof error.code === "string"
      && (error.code === "RUNTIME_ALREADY_RUNNING" || Object.hasOwn(constants.errno, error.code))) return error.code;
  }
  return "disposable-upgrade-failed";
}

export async function disposableUpgradeCli(args: readonly string[], write: (line: string) => void, fail: (line: string) => void): Promise<number> {
  try { return await runDisposableUpgrade(args, write); }
  catch (error) {
    fail(`${failureMessage(error)}\n`);
    return 1;
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  process.exitCode = await disposableUpgradeCli(process.argv.slice(2), line => process.stdout.write(line), line => process.stderr.write(line));
}
