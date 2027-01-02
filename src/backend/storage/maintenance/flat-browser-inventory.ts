import { fileStatus, fileIdentityObservation, privateFileNumber } from "../file-identity.js";
import { lstatSync, opendirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { BrowserSystemIdSchema } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { resolveConfigWithProvenance } from "../../app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { InstallationLease } from "../admission/installation.js";
import { offlineMaintenanceWorkspace, type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../admission/process-root.js";
import { privatePathRejects } from "../private-path.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { stoppedReadFlatArchiveInventory } from "../sqlite/authority-database/stopped-inventory-reads.js";
import { UnboundPredecessorBackupManifestSchema } from "../sqlite/recovery-contracts.js";
import { type captureFlatArchiveSource, file, hash } from "./existing-data-backup-files.js";
import type { RetainedBrowserProfile, ProfileBrowserClosure } from "./profile-browser-inventory.js";

type FlatBrowserProbe = Readonly<{
  owner: InstallationLease;
  operation: OfflineMaintenanceOperation;
  root: string;
  clock: Clock;
  browserClosure: ProfileBrowserClosure;
}>;

export async function probeFlatBrowserInventoryClosed({ owner, operation, root, clock, browserClosure }: FlatBrowserProbe) {
  const capture = () => flatBackupBrowserCensus(root, operation, clock);
  const census = capture();
  await browserClosure.probeClosed({ profiles: census.profiles, timing: census.timing, clock, signal: new AbortController().signal, owner, flatSource: { operation, capture } });
}

export class StorageBackupClosureUnprovedError extends Error {
  readonly code = "STORAGE_BACKUP_CLOSURE_UNPROVED";
  constructor(cause?: unknown) { super(ERROR_CATALOG.STORAGE_BACKUP_CLOSURE_UNPROVED.text, { cause }); this.name = "StorageBackupClosureUnprovedError"; }
}

function flatDirectories(profileRoot: string, operation: OfflineMaintenanceOperation) {
  const identities: Array<{ path: string; device: number | string; inode: number | string; mode: number; owner: number }> = [];
  const profiles: RetainedBrowserProfile[] = [];
  const inspect = (path: string) => {
    const info = fileStatus(path);
    if (!info.isDirectory() || info.isSymbolicLink() || privatePathRejects(path, info, "group-write")) throw new StorageBackupClosureUnprovedError();
    identities.push({ path, ...fileIdentityObservation({ device: info.dev, inode: info.ino }), mode: privateFileNumber(info.mode), owner: privateFileNumber(info.uid) });
  };
  const children = (path: string) => {
    inspect(path);
    const directory = opendirSync(path), entries: Dirent[] = [];
    let primary: { error: unknown } | undefined;
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (entry.isSymbolicLink() || entries.length >= 64) throw new StorageBackupClosureUnprovedError();
        entries.push(entry);
      }
    } catch (error) { primary = { error }; }
    try { directory.closeSync(); }
    catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory, restore: operation }); }
    if (primary !== undefined) throw primary.error;
    return entries.sort((left, right) => left.name.localeCompare(right.name));
  };
  const add = (path: string) => {
    if (profiles.length >= 64) throw new StorageBackupClosureUnprovedError();
    inspect(path); profiles.push({ profileRoot, profileDirectory: path, cleanupCompleted: false });
  };
  return { children, add, profiles, identities };
}

function collectWorkerSlot(path: string, { children, add }: ReturnType<typeof flatDirectories>) {
  for (const system of children(path)) {
    if (!system.isDirectory() || !BrowserSystemIdSchema.safeParse(system.name).success) throw new StorageBackupClosureUnprovedError();
    add(join(path, system.name));
  }
}

function collectFlatRoot(profileRoot: string, directories: ReturnType<typeof flatDirectories>) {
  const { children, add } = directories;
  for (const entry of children(profileRoot)) {
    if (!entry.isDirectory()) throw new StorageBackupClosureUnprovedError();
    const path = join(profileRoot, entry.name);
    if (/^w[1-9]\d*$/u.test(entry.name)) collectWorkerSlot(path, directories);
    else if (/^onboarding-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-){3}g[1-9]\d*$/u.test(entry.name)) add(path);
    else throw new StorageBackupClosureUnprovedError();
  }
}

function readFlatSourceInventory(root: string, operation: OfflineMaintenanceOperation) {
  return stoppedReadFlatArchiveInventory(join(root, "state.db"), operation);
}

export function assertFlatBackupSource(root: string, operation: OfflineMaintenanceOperation): void {
  readFlatSourceInventory(root, operation);
}

export function flatBackupBrowserCensus(root: string, operation: OfflineMaintenanceOperation, clock: Clock,
  timing?: Readonly<{ launchTimeoutMs: number; closeProofMs: number }>) {
  operation.assertHeld();
  const workspace = offlineMaintenanceWorkspace(operation);
  if (root !== join(workspace, rebuildRuntimeIsolation.stateRoot)) throw new StorageBackupClosureUnprovedError();
  assertOfflineMaintenanceForProcessRoot(operation, join(workspace, rebuildRuntimeIsolation.processLockRoot));
  const profileRoot = join(root, "browsers");
  if (timing === undefined) {
    const { settings } = readFlatSourceInventory(root, operation);
    const config = resolveConfigWithProvenance(settings, { primaryDisplay: null }, clock, { stateRoot: root, artifactRoot: join(root, "artifacts") }).config;
    if (config.paths.browserProfileRoot !== profileRoot) throw new StorageBackupClosureUnprovedError();
    timing = { launchTimeoutMs: config.timeouts.sessionAcquireMs, closeProofMs: config.browser.closeProofMs };
  }
  const directories = flatDirectories(profileRoot, operation);
  const { profiles, identities } = directories;
  if (lstatSync(profileRoot, { throwIfNoEntry: false }) !== undefined) collectFlatRoot(profileRoot, directories);
  return { profiles, identities, identity: canonicalJsonStringify({ profileRoot, identities, profiles }),
    timing };
}

export function verifyAuthorityPairs(admission: RuntimeAdmission, source: ReturnType<typeof captureFlatArchiveSource>) {
  const authorityFiles = source.document.members.filter(member => member.kind === "file" && member.path.startsWith("profile/backups/authority/"));
  for (const entry of authorityFiles) {
    const databasePath = entry.path.endsWith(".manifest.json") ? entry.path.slice(0, -".manifest.json".length) : entry.path;
    if (!authorityFiles.some(member => member.path === databasePath) || !authorityFiles.some(member => member.path === `${databasePath}.manifest.json`)) throw new Error("flat-archive-authority-pair-required");
    if (entry.path !== databasePath) continue;
    const physicalPath = join(admission.stateRoot, databasePath.slice("profile/".length));
    const manifest = UnboundPredecessorBackupManifestSchema.parse(JSON.parse(file(`${physicalPath}.manifest.json`).bytes.toString("utf8")));
    const bytes = file(physicalPath, "authority database").bytes;
    if (manifest.schemaVersion !== 6 || manifest.backupFileName !== databasePath.split("/").at(-1)
      || manifest.sha256 !== hash(bytes) || manifest.byteSize !== bytes.byteLength) throw new Error("flat-archive-authority-pair-refused");
    stoppedReadFlatArchiveInventory(physicalPath, admission.machine.maintenanceOperation());
  }
}
