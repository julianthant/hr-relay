import { createHash } from "node:crypto";
import { createReadStream, lstatSync, rmSync, rmdirSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { RuntimeAdmission } from "../admission/admission.js";
import { LOG_DATABASE_NAMES } from "../events/log-mutations.js";
import { fsyncPath } from "../private-path.js";
import { assertWindowsBackupSelfContained, requireCompletedBackup } from "../sqlite/backup-manifests.js";
import { backupLogFileMatches, backupLogPaths } from "../sqlite/backup-service.js";
import type { AuthorityBackupManifest } from "../sqlite/recovery-contracts.js";
import { loadCustodyNative } from "../windows-backup-handles.js";

export const ManifestSuffix = ".manifest.json";

function backupEntry(path: string) {
  const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stats !== undefined && (process.platform === "win32" || path.endsWith(".sqlite") || path.endsWith(ManifestSuffix))
    && (!stats.isFile() || stats.nlink !== 1n)) throw new Error("session-backup-entry-unsafe");
  return stats;
}

function fileIdentity(stats: ReturnType<typeof backupEntry>): string {
  return stats === undefined ? "missing" : `${String(stats.dev)}:${String(stats.ino)}:${String(stats.size)}:${String(stats.mtimeNs)}:${String(stats.ctimeNs)}`;
}

export async function backupBytesMatch(path: string, manifest: AuthorityBackupManifest): Promise<boolean> {
  const stats = backupEntry(path);
  if (stats === undefined || stats.size !== BigInt(manifest.byteSize)) return false;
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  if (hash.digest("hex") !== manifest.sha256) return false;
  const logFiles = manifest.logFiles;
  if (logFiles !== undefined) {
    for (const name of LOG_DATABASE_NAMES) if (!await backupLogFileMatches(`${path}.${name}.db`, logFiles[name])) return false;
  }
  return true;
}

function backupFiles(path: string): string[] {
  return [path, ...[path, ...backupLogPaths(path)].flatMap(database =>
    ["-wal", "-shm", "-journal"].map(suffix => database + suffix)), ...backupLogPaths(path)];
}

function removeBackupEntry(path: string): void {
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata?.isDirectory()) rmdirSync(path);
  else rmSync(path, { force: true });
}

export function removeBackupFiles(path: string): void {
  if (process.platform === "win32") return;
  for (const candidate of backupFiles(path).slice(1)) removeBackupEntry(candidate);
  removeBackupEntry(path);
}

export type FileProof = Readonly<{ path: string; identity: string; nativeId?: string; manifest: boolean }>;

export function proofs(state: string): FileProof[] {
  const files = process.platform === "win32" ? [state, ...backupLogPaths(state)] : backupFiles(state);
  return [state + ManifestSuffix, ...files].map((path, index) => {
    const stats = backupEntry(path);
    const proof = { path, identity: fileIdentity(stats), manifest: index === 0 };
    return stats ? { ...proof, nativeId: [stats.dev, stats.ino].join("/") } : proof;
  });
}

export function assertWindowsMembership(pair: FileProof[], manifest: AuthorityBackupManifest) {
  if (process.platform !== "win32") return;
  const required = manifest.logFiles === undefined ? 2 : pair.length;
  if (pair.some((file, index) => (file.nativeId !== undefined) !== (index < required))) throw new Error("session-backup-entry-unsafe");
  assertWindowsCopies(pair);
}

export type SessionPlan = Readonly<{ keep: readonly FileProof[]; retire: readonly FileProof[] }>;

function assertUnchanged(proof: FileProof): void {
  if (fileIdentity(backupEntry(proof.path)) !== proof.identity) throw new Error("session-backup-retirement-changed");
}

export function assertWindowsCopies(files: readonly FileProof[]): void {
  if (process.platform !== "win32") return;
  for (const proof of files) {
    assertUnchanged(proof);
    if (proof.manifest) requireCompletedBackup(proof.path);
    else assertWindowsBackupSelfContained(proof.path);
  }
}

function retireWindows(admission: RuntimeAdmission, directory: string, plan: SessionPlan) {
  assertWindowsCopies(plan.keep);
  const remaining = [...plan.retire];
  for (const [index, proof] of remaining.entries()) {
    if (proof.nativeId === undefined) continue;
    admission.upgrade.assertAuthorityBackupWrite(directory);
    assertWindowsCopies(plan.keep);
    assertWindowsCopies(remaining);
    loadCustodyNative().removeBackup(proof.path, proof.nativeId);
    remaining[index] = { path: proof.path, manifest: proof.manifest, identity: "missing" };
    fsyncPath(directory);
  }
  assertWindowsCopies(remaining);
}

export function retire(admission: RuntimeAdmission, directory: string, plan: SessionPlan): void {
  if (plan.keep.length < 2 || plan.keep.slice(0, 2).some(proof => proof.identity === "missing")) throw new Error("session-backup-keeper-unproved");
  if (process.platform === "win32") return retireWindows(admission, directory, plan);
  for (const proof of [...plan.keep, ...plan.retire]) assertUnchanged(proof);
  const retireOrder = [...plan.retire.filter(proof => !proof.path.endsWith(".sqlite")), ...plan.retire.filter(proof => proof.path.endsWith(".sqlite"))];
  for (const proof of retireOrder) {
    if (proof.identity === "missing") continue;
    assertUnchanged(proof);
    admission.upgrade.assertAuthorityBackupWrite(directory);
    removeBackupEntry(proof.path);
    fsyncPath(directory);
  }
}
