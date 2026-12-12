import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { branchProfilesRoot, currentApplicationDataHostFacts, installedApplicationDataWorkspace, type ApplicationDataHostFacts } from "../../src/backend/app/config/launch-workspace.js";
import { acquireRuntimeLifetimeLock, RuntimeAlreadyRunningError } from "../../src/backend/storage/admission/lifetime-lock.js";
import { BranchNameSchema, runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { allocateBranch, BranchProfileRefusedError, readRegistry, writeRegistry, type BranchRow } from "./branch-registry.js";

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

function ownedFolder(root: string, row: BranchRow): string {
  const folder = join(root, row.binding.folder);
  requireDirectory(folder);
  const marker = join(folder, ".relay-branch");
  if (lstatSync(marker, { throwIfNoEntry: false })?.isFile() !== true || readFileSync(marker, "utf8") !== row.id) {
    throw new BranchProfileRefusedError("branch-owner-mismatch");
  }
  return folder;
}

async function acquire(options: BranchCopyOptions, port: number, profile: string) {
  try { return await (options.acquire ?? acquireRuntimeLifetimeLock)(port); }
  catch (error) {
    if (error instanceof RuntimeAlreadyRunningError) throw new BranchProfileRefusedError(`profile-running: stop ${profile} first`);
    throw error;
  }
}

async function createBranch(root: string, rows: BranchRow[], options: BranchCopyOptions): Promise<string> {
  const row = allocateBranch(options.branch, rows);
  const target = join(root, row.binding.folder);
  const source = installedApplicationDataWorkspace(options.host ?? currentApplicationDataHostFacts(), "development");
  const { copyDisposableProfile, rebindControlWorkspace } = await import("../verify/prelogin-rehearsal.js");
  const lock = await acquire(options, runtimeProfiles.development.lockPort, "development");
  try {
    requireDirectory(source);
    mkdirSync(target, { mode: 0o700 });
    try {
      copyDisposableProfile(source, target, "tracker");
      rebindControlWorkspace(target, target);
      writeFileSync(join(target, ".relay-branch"), row.id, { flag: "wx", mode: 0o600 });
      writeRegistry(root, [...rows, row]);
    } catch (cause) {
      rmSync(target, { recursive: true });
      throw cause;
    }
    return report(root, row);
  } finally { await lock.close(); }
}

function retireBranch(root: string, rows: BranchRow[], row: BranchRow): void {
  const target = ownedFolder(root, row);
  const retired = join(root, `.removing-${randomUUID()}`);
  renameSync(target, retired);
  try { writeRegistry(root, rows.filter(other => other !== row)); }
  catch (cause) { renameSync(retired, target); throw cause; }
  rmSync(retired, { recursive: true });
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
    const row = rows.find(candidate => candidate.binding.branch === branch);
    if (row === undefined) {
      if (remove) throw new BranchProfileRefusedError(`branch-unregistered: ${branch}`);
      return await createBranch(root, rows, options);
    }
    if (remove) return await removeBranch(root, rows, row, options);
    ownedFolder(root, row);
    return report(root, row);
  } finally { rmdirSync(mutex); }
}
