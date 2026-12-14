import { existsSync, type BigIntStats, type Stats } from "node:fs";
import { join } from "node:path";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { fileIdentityObservation, noSymlinkAncestry, privateFileNumber, readPrivateFile, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { fileStatus } from "../../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import type { ProfileBrowserClosure } from "../../maintenance/profile-inventory.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import type { RuntimeAdmission } from "../admission.js";
import { assertStoppedMachineMaintenance, type InstallationLease } from "../installation.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { recordOf, type IssueAdmission } from "./admission-record.js";
import { stoppedMachineMaintenance } from "./machine-lease.js";

export class ProfileFlatStoreMigrationError extends Error {
  readonly code = "PROFILE_FLAT_STORE_MIGRATION_FAILED";
  constructor(cause: unknown) { super(ERROR_CATALOG.PROFILE_FLAT_STORE_MIGRATION_FAILED.text, { cause }); this.name = "ProfileFlatStoreMigrationError"; }
}

type FlatSource = Readonly<{ lease: InstallationLease; restore: OfflineMaintenanceOperation; workspace: string; root: string; ancestry: Map<string, DirectoryIdentity> }>;
type BackupClosure = Awaited<ReturnType<typeof import("../../maintenance/profile-inventory.js").prepareStoppedBackupClosure>>;

const CONTROL_FILES = ["profile-registry.json", "profile-flat-claim.json", "profile-publication.json", "profile-owner-claims"];

function flatSourceCheck(self: RuntimeAdmission, source: FlatSource, flat: typeof import("../../maintenance/flat-start-clean.js")): () => void {
  const { lease, restore, workspace, root, ancestry } = source;
  const artifacts = join(root, "artifacts");
  let cleanupIdentity: string | undefined;
  return () => {
    self.assertLive(); assertStoppedMachineMaintenance(lease, restore);
    if (self.stateRoot !== root || self.artifactRoot !== artifacts) throw new Error("flat-backup-source-refused");
    if (!noSymlinkAncestry(root, ancestry) || !noSymlinkAncestry(artifacts, ancestry)) throw new Error("flat-backup-source-changed");
    const pending = lease.readFlatStartCleanIntent();
    if (pending !== undefined) {
      const { cursor: _cursor, pending: _pending, phase: _phase, result: _result, ...identity } = pending;
      const current = canonicalJsonStringify(identity);
      if (cleanupIdentity !== undefined && current !== cleanupIdentity) throw new Error("flat-start-clean-intent-changed");
      cleanupIdentity = current;
      flat.assertFlatStartCleanFiles(flat.readFlatStartCleanSource(workspace, self.locator.installationId, pending), pending);
      return;
    }
    if (self.stateRoot !== root || self.artifactRoot !== artifacts
      || ["machine", "profiles"].some(name => existsSync(join(root, name)))
      || CONTROL_FILES.some(name => existsSync(join(workspace, ".tracker", "control", name)))) throw new Error("flat-backup-source-refused");
  };
}

function fileWitness(info: Stats | BigIntStats | undefined) {
  return info === undefined ? undefined : {
    ...fileIdentityObservation({ device: info.dev, inode: info.ino }), mode: privateFileNumber(info.mode), owner: privateFileNumber(info.uid), links: privateFileNumber(info.nlink),
    size: privateFileNumber(info.size), modified: "mtimeNs" in info ? info.mtimeNs.toString() : info.mtimeMs, changed: "ctimeNs" in info ? info.ctimeNs.toString() : info.ctimeMs };
}

function flatSourceFiles(path: string) {
  return ["", "-wal", "-shm", "-journal"].map(suffix => {
    const sourcePath = `${path}${suffix}`;
    const value = readPrivateFile(sourcePath, { label: "authority database", maxBytes: 512 * 1024 * 1024 });
    return { sourcePath, before: canonicalJsonStringify(fileWitness(value?.stat) ?? null) };
  });
}

async function forStoppedFlatSource(self: RuntimeAdmission, issue: IssueAdmission): Promise<RuntimeAdmission> {
  const { lease, restore } = stoppedMachineMaintenance(self), context = lease.readInstallationContext();
  const root = join(context.workspace, rebuildRuntimeIsolation.stateRoot), path = join(root, "state.db");
  const processLockRoot = join(context.workspace, rebuildRuntimeIsolation.processLockRoot);
  const ancestry = new Map<string, DirectoryIdentity>();
  noSymlinkAncestry(root, ancestry); noSymlinkAncestry(join(root, "artifacts"), ancestry);
  const assertSource = flatSourceCheck(self, { lease, restore, workspace: context.workspace, root, ancestry }, await import("../../maintenance/flat-start-clean.js"));
  assertSource();
  if (!self.machine.requiresFlatStoreMigration()) throw new Error("flat-backup-source-required");
  const sources = flatSourceFiles(path);
  const assertHeld = () => {
    assertSource();
    if (lease.flatStoreMigrationPending()) return;
    for (const source of sources) if (canonicalJsonStringify(fileWitness(fileStatus(source.sourcePath, true)) ?? null) !== source.before) throw new Error("flat-backup-source-changed");
  };
  const child = issue({ authority: { assertHeld, readInstallationContext: () => self.readInstallationContext(), release: () => self.release() },
    stateRoot: root, artifactRoot: join(root, "artifacts"), authorityDatabasePaths: [path], scope: "flat-backup", mode: "exclusive",
    locator: recordOf(self).locator, profileParent: self, flatBackup: { sourcePath: path, processLockRoot } });
  try {
    const { AuthorityDatabase } = await import("../../sqlite/authority-database.js");
    if (!lease.flatStoreMigrationPending()) AuthorityDatabase.stopped.readFlatArchiveInventory(path, restore);
    return child;
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: child });
    child.release(); throw error;
  }
}

async function backupFlatSource(source: Pick<FlatSource, "lease" | "restore">, backup: RuntimeAdmission, closure: BackupClosure): Promise<void> {
  const { lease, restore } = source;
  const { assertStoppedBackupClosure, flatBackupBrowserCensus } = await import("../../maintenance/profile-inventory.js");
  const { backupFlatStorage } = await import("../../maintenance/existing-data-backup.js");
  await backupFlatStorage(closure, backup, systemClock);
  const { timing } = flatBackupBrowserCensus(backup.stateRoot, restore, systemClock);
  assertStoppedBackupClosure(closure, backup, restore); lease.prepareFlatStartClean(restore, timing);
}

async function startCleanFlatStore(self: RuntimeAdmission, issue: IssueAdmission, browserClosure: ProfileBrowserClosure): Promise<void> {
  const { lease, restore } = stoppedMachineMaintenance(self);
  try {
    assertMaintenanceCustodyAvailable("layout-migration");
    if (!lease.flatStoreMigrationPending()) {
      const { captureFlatArchiveSource } = await import("../../maintenance/existing-data-backup-files.js");
      const { assertFlatStartCleanCredentials } = await import("../../maintenance/flat-start-clean.js");
      assertFlatStartCleanCredentials(captureFlatArchiveSource({ workspace: lease.readInstallationContext().workspace,
        stateRoot: self.stateRoot, installationId: self.locator.installationId, operationId: restore.operationId }).document);
    }
    const backup = await forStoppedFlatSource(self, issue);
    const { prepareStoppedBackupClosure } = await import("../../maintenance/profile-inventory.js");
    const closure = await prepareStoppedBackupClosure(browserClosure, backup, restore, { clock: systemClock,
      processLockRoot: join(lease.readInstallationContext().workspace, rebuildRuntimeIsolation.processLockRoot) });
    if (!lease.flatStoreMigrationPending()) await backupFlatSource({ lease, restore }, backup, closure);
    await lease.startCleanFlatStore(restore, backup, closure);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: self });
    throw new ProfileFlatStoreMigrationError(error);
  }
}

async function forStoppedFlatBackup(self: RuntimeAdmission, issue: IssueAdmission): Promise<RuntimeAdmission> {
  const { lease } = stoppedMachineMaintenance(self);
  assertMaintenanceCustodyAvailable("backup");
  if (lease.flatStoreMigrationPending()) throw new Error("flat-start-clean-pending");
  return forStoppedFlatSource(self, issue);
}

export function flatStoreMembers(self: RuntimeAdmission, issue: IssueAdmission) {
  return {
    startCleanFlatStore: (browserClosure: ProfileBrowserClosure) => startCleanFlatStore(self, issue, browserClosure),
    forStoppedFlatBackup: () => forStoppedFlatBackup(self, issue),
  };
}
