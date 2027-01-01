import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../src/backend/storage/configuration/duo-signing.js";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { branchProfilesRoot, currentApplicationDataHostFacts, installedApplicationDataWorkspace, type ApplicationDataHostFacts } from "../../src/backend/app/config/launch-workspace.js";
import { acquireRuntimeLifetimeLock, RuntimeAlreadyRunningError } from "../../src/backend/storage/admission/lifetime-lock.js";
import { hostConfigFacts, type HostConfigFacts } from "../../src/models/config/host-display.js";
import { hostAwareResolutionEnvironment } from "../../src/models/config/secrets.js";
import { probePrimaryDisplay } from "../../src/backend/app/host/primary-display.js";
import { BranchNameSchema, runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { BranchProfileRefusedError, readRegistry, type BranchRow } from "../../src/backend/app/config/branch-registry.js";
import { allocateBranch, writeRegistry } from "./branch-registry.js";

interface BranchCopyOptions {
  readonly branch: string;
  readonly remove: boolean;
  readonly host?: ApplicationDataHostFacts;
  readonly acquire?: typeof acquireRuntimeLifetimeLock;
}

function requireDirectory(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true || realpathSync(path) !== path) {
    throw new BranchProfileRefusedError("branch-directory-refused");
  }
}

function report(root: string, { binding }: BranchRow): string {
  const { branch, folder, backendPort, lockPort, launcherLockPort, frontendPort } = binding;
  return [
    `profile: ${branch}`, `data: ${join(root, folder)}`,
    `ports: backend ${String(backendPort)}, lock ${String(lockPort)}, launcher lock ${String(launcherLockPort)}, frontend ${String(frontendPort)}`,
  ].join("\n");
}

const ownerFile = ".relay-branch";

function ownerBytes({ id, binding }: BranchRow): string {
  return JSON.stringify({ id, binding });
}

function verifyFolder(root: string, row: BranchRow): void {
  const folder = join(root, row.binding.folder);
  if (row.removing && lstatSync(folder, { throwIfNoEntry: false }) === undefined) return;
  requireDirectory(folder);
  if (row.removing && readdirSync(folder).length === 0) return;
  const marker = join(folder, ownerFile);
  const file = lstatSync(marker, { throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1 || readFileSync(marker, "utf8") !== ownerBytes(row)) {
    throw new BranchProfileRefusedError("branch-owner-mismatch");
  }
}

function verifyRegistry(root: string, rows: BranchRow[]): void {
  const folders = new Set(rows.map(row => row.binding.folder));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === ".registry-lock" || entry.isFile() && !entry.name.startsWith("branch-")) continue;
    if (!folders.has(entry.name)) throw new BranchProfileRefusedError("branch-registry-mismatch");
  }
  for (const row of rows) verifyFolder(root, row);
}

async function acquire(options: BranchCopyOptions, port: number, profile: string) {
  try { return await (options.acquire ?? acquireRuntimeLifetimeLock)(port); }
  catch (error) {
    if (error instanceof RuntimeAlreadyRunningError) throw new BranchProfileRefusedError(`profile-running: stop ${profile} first`);
    throw error;
  }
}

async function prepareReadOnlyCopy(workspace: string, row: BranchRow, options: BranchCopyOptions, host: HostConfigFacts): Promise<void> {
  const { blockKeychainWrites } = await import("../verify/clone-keychain.js");
  const code = "branch-copy-keychain-write-refused";
  const guard = blockKeychainWrites(code);
  try {
    await prepareBranchSettings(workspace, row, options, host);
  } catch (cause) {
    if (guard.attempted) throw new BranchProfileRefusedError(code, { cause });
    throw cause;
  } finally { guard.restore(); }
  if (guard.attempted) throw new BranchProfileRefusedError(code);
}

async function prepareBranchSettings(workspace: string, row: BranchRow, options: BranchCopyOptions, host: HostConfigFacts): Promise<void> {
  const { requiresCredentialRecovery } = await import("../../src/backend/storage/admission/release-control.js");
  const { upgradeRegisteredPersonStores } = await import("../../src/backend/app/composition/startup-person-stores.js");
  const { acquireEntrypointAdmission } = await import("../../src/backend/storage/admission/bootstrap-admission.js");
  const { rebaseCloneSettings } = await import("../verify/disposable-clone-settings.js");
  const lifetime = await acquire(options, row.binding.lockPort, row.binding.branch);
  try {
    if (requiresCredentialRecovery(workspace, lifetime)) throw new BranchProfileRefusedError("branch-copy-credential-recovery-required");
    await upgradeRegisteredPersonStores(workspace, lifetime, host);
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    try {
      const { activeProfileId } = machine.readProfileRegistry();
      if (activeProfileId === null) throw new BranchProfileRefusedError("branch-copy-active-workspace-required");
      const person = machine.profiles.admitProfile(activeProfileId);
      try {
        rebaseCloneSettings({ person, workspace, host, owner: "branch-copy" });
      } finally { person.release(); }
    } finally { machine.release(); }
  } finally { await lifetime.close(); }
}

async function createBranch(root: string, rows: BranchRow[], options: BranchCopyOptions): Promise<string> {
  const row = allocateBranch(options.branch, rows);
  const target = join(root, row.binding.folder);
  const source = installedApplicationDataWorkspace(options.host ?? currentApplicationDataHostFacts(), "development");
  const { copyDisposableProfile, rebindControlWorkspace } = await import("../verify/prelogin-rehearsal.js");
  const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
  const lock = await acquire(options, runtimeProfiles.development.lockPort, "development");
  try {
    requireDirectory(source);
    mkdirSync(target, { mode: 0o700 });
    try {
      copyDisposableProfile(source, target, "tracker");
      rebindControlWorkspace(target, target);
      await prepareReadOnlyCopy(target, row, options, host);
      writeFileSync(join(target, ownerFile), ownerBytes(row), { flag: "wx", mode: 0o600 });
      writeRegistry(root, [...rows, row]);
    } catch (cause) {
      rmSync(target, { recursive: true });
      throw cause;
    }
    return report(root, row);
  } finally { await lock.close(); }
}

function retireBranch(root: string, rows: BranchRow[], row: BranchRow): void {
  verifyFolder(root, row);
  if (!row.removing) {
    writeRegistry(root, rows.map(other => other === row ? { ...row, removing: true } : other));
  }
  const folder = join(root, row.binding.folder);
  if (lstatSync(folder, { throwIfNoEntry: false }) !== undefined) {
    for (const entry of readdirSync(folder)) {
      if (entry !== ownerFile && entry !== DISPOSABLE_PROFILE_CLONE_MARKER) rmSync(join(folder, entry), { recursive: true });
    }
    rmSync(join(folder, DISPOSABLE_PROFILE_CLONE_MARKER), { force: true });
    rmSync(join(folder, ownerFile), { force: true });
    rmdirSync(folder);
  }
  writeRegistry(root, rows.filter(other => other !== row));
}

async function removeBranch(root: string, rows: BranchRow[], row: BranchRow, options: BranchCopyOptions): Promise<string> {
  const { branch, lockPort, launcherLockPort } = row.binding;
  const lifetime = await acquire(options, lockPort, branch);
  try {
    const launcher = await acquire(options, launcherLockPort, branch);
    try {
      retireBranch(root, rows, row);
      return `removed ${report(root, row)}`;
    } finally { await launcher.close(); }
  } finally { await lifetime.close(); }
}

export async function runBranchCopy(options: BranchCopyOptions): Promise<string> {
  const { branch, remove } = options;
  if (!BranchNameSchema.safeParse(branch).success) throw new BranchProfileRefusedError(`branch-refused: ${branch}`);
  const root = branchProfilesRoot(options.host ?? currentApplicationDataHostFacts());
  mkdirSync(root, { recursive: true, mode: 0o700 });
  requireDirectory(root);
  const mutex = join(root, ".registry-lock");
  mkdirSync(mutex, { mode: 0o700 });
  try {
    const rows = readRegistry(root);
    verifyRegistry(root, rows);
    const row = rows.find(candidate => candidate.binding.branch === branch);
    if (row === undefined) {
      if (remove) throw new BranchProfileRefusedError(`branch-unregistered: ${branch}`);
      return await createBranch(root, rows, options);
    }
    if (remove) return await removeBranch(root, rows, row, options);
    if (row.removing) throw new BranchProfileRefusedError("branch-removal-pending: retry --remove");
    return report(root, row);
  } finally { rmdirSync(mutex); }
}
