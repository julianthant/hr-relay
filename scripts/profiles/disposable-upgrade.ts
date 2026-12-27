import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { currentApplicationDataHostFacts, installedApplicationDataWorkspace, runtimeBranch } from "../../src/backend/app/config/launch-workspace.js";
import { assertDisposableDirectory, copySigninFixtureWorkspace, disposableProfileWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../src/backend/storage/configuration/duo-signing.js";
import { readPendingShutdownBackup } from "../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, readSeededLaunch } from "../../src/models/config/secrets.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { runDevDashboard } from "../dev/dashboard.js";
import { bindLauncherLock, closeServer } from "../dev/launcher-bind.js";
import { copyDisposableProfile, rebindControlWorkspace, rehearsalControlFiles } from "../verify/prelogin-rehearsal.js";

const profile = "development";
const ports = runtimeProfiles[profile];

function readControl(path: string): unknown {
  const text = readFileSync(path, "utf8");
  try { return JSON.parse(text); }
  catch { throw new Error("disposable-upgrade-control-refused"); }
}

function copyStoppedProfile(): string {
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
  const launcher = await bindLauncherLock(ports.launcherLockPort);
  if (launcher === undefined) throw new Error("dashboard launcher already running");
  try {
    const lock = await acquireRuntimeLifetimeLock(ports.lockPort);
    try { return copyStoppedProfile(); }
    finally { await lock.close(); }
  } finally { await closeServer(launcher); }
}

export async function runDisposableUpgrade(args: readonly string[], write: (line: string) => void): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--copy-only")) {
    throw new Error("Usage: tsx scripts/profiles/disposable-upgrade.ts [--copy-only]");
  }
  if (runtimeBranch !== undefined || disposableProfileWorkspace !== undefined || copySigninFixtureWorkspace() !== undefined || readSeededLaunch() !== undefined) {
    throw new Error("disposable-upgrade-source-refused");
  }
  const workspace = await prepareCopy();
  write(`Disposable profile: ${workspace}\n`);
  if (args.length === 1) return 0;
  process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV] = workspace;
  return runDevDashboard({ mode: "backend", profile, frontendOwnerFile: join(workspace, "frontend-owner") });
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  process.exitCode = await runDisposableUpgrade(process.argv.slice(2), line => process.stdout.write(line));
}
