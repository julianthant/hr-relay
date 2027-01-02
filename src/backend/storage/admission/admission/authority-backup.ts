import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, isOpenableAuthoritySchemaVersion, type MaintenanceAuthoritySchemaVersion } from "../../../../models/config/authority-schema-versions.js";
import { inspectAuthorityBackupReadOnly } from "../../sqlite/backup-inspection.js";
import type { AuthorityBackupExpectedSource } from "../../sqlite/database-identity.js";
import { readProfileDatabaseBinding } from "../../sqlite/profile-local-databases.js";
import type { RuntimeAdmission } from "../admission.js";
import { requireStoppedControlProfileInventory, type InstallationLease } from "../installation.js";
import { AuthorityBackupWriteName, recordOf } from "./admission-record.js";
import { stoppedControlBackupPath } from "./path-checks.js";

function assertStoppedAuthorityBackup(self: RuntimeAdmission, path: string, processLockRoot: string): void {
  const r = recordOf(self);
  if (r.scope === "profile") {
    self.stopped.assertStoppedProfile(self.machine.maintenanceOperation());
    if (resolve(path) !== join(r.stateRoot, "state.db")) throw new Error("profile-maintenance-source-refused");
    const context = self.readInstallationContext();
    if (context === undefined) throw new Error("profile-parent-context-unavailable");
    self.machine.assertFixedProcessLockRoot(context.workspace, processLockRoot);
    return;
  }
  if (r.flatBackup === undefined) { self.upgrade.assertStoppedProfileUpgrade(path, processLockRoot); return; }
  self.assertLive();
  if (path !== r.flatBackup.sourcePath || processLockRoot !== r.flatBackup.processLockRoot) throw new Error("flat-backup-source-refused");
}

function flatBackupTiming(self: RuntimeAdmission) {
  self.assertLive();
  const parent = recordOf(self).profileParent;
  if (!self.checks.isFlatBackup() || parent === undefined || recordOf(parent).scope !== "installation") throw new Error("flat-backup-authority-required");
  return (recordOf(parent).authority as InstallationLease).readFlatStartCleanIntent()?.timing;
}

function backupDirectoryPath(self: RuntimeAdmission, path: string): boolean {
  const directory = join(recordOf(self).stateRoot, "backups", "authority");
  if (process.platform === "win32" && recordOf(self).scope === "profile-maintenance" && basename(path) === "state.sqlite.tmp") {
    const folder = dirname(path);
    return resolve(path) === path && dirname(folder) === directory
      && /^\.authority-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.logs\.tmp$/u.test(basename(folder));
  }
  return isAbsolute(path) && resolve(path) === path && (path === directory || dirname(path) === directory && AuthorityBackupWriteName.test(basename(path)));
}

function assertAuthorityBackupWrite(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  if (r.predecessorRestore !== undefined) throw new Error("profile-maintenance-backup-path-refused");
  if (r.scope === "stopped-control-inventory") {
    self.assertLive();
    if (r.predecessorBackup === true && backupDirectoryPath(self, path)) {
      self.checks.assertStateRoot(path);
      return;
    }
    if (!stoppedControlBackupPath(self, path)) throw new Error("profile-control-upgrade-backup-path-refused");
    return;
  }
  if (r.scope === "profile-maintenance" || (r.scope === "profile-upgrade" && r.readyUpgrade === undefined)) {
    self.assertLive();
    if (!backupDirectoryPath(self, path)) throw new Error("profile-maintenance-backup-path-refused");
    self.checks.assertStateRoot(path);
    return;
  }
  if (r.flatBackup !== undefined) throw new Error("flat-backup-archive-only");
  const backup = r.readyUpgrade;
  if (backup !== undefined) {
    self.assertLive();
    if (backup.copyPath !== undefined || backup.qualification.current.kind !== "qualified" || !backupDirectoryPath(self, path)) throw new Error("profile-stopped-upgrade-backup-refused");
    self.checks.assertStateRoot(path);
    return;
  }
  self.assertWritable();
}

function assertAuthorityBackupSource(self: RuntimeAdmission, path: string, sourceFingerprint: string): void {
  const r = recordOf(self);
  if (r.flatBackup !== undefined) throw new Error("flat-backup-archive-only");
  const backup = r.readyUpgrade;
  self.checks.assertReadOnlyAuthorityDatabase(path);
  if (backup === undefined) return;
  const proof = backup.qualification.current;
  if (backup.copyPath !== undefined || path !== backup.sourcePath || proof.kind !== "qualified" || proof.sourceFingerprint !== sourceFingerprint) {
    backup.qualification.current = { kind: "revoked" };
    throw new Error("profile-stopped-upgrade-source-changed");
  }
}

function authorityBackupExpectedSource(self: RuntimeAdmission): AuthorityBackupExpectedSource {
  self.assertLive();
  const r = recordOf(self);
  const path = join(r.stateRoot, "state.db");
  if (r.flatBackup !== undefined) throw new Error("flat-backup-archive-only");
  if (r.scope === "profile-upgrade") {
    self.checks.assertReadOnlyAuthorityDatabase(path);
    self.machine.assertOfflineMaintenance(self.machine.maintenanceOperation());
    const observed = readProfileDatabaseBinding(path);
    if (observed.state === "unbound") {
      const inspection = inspectAuthorityBackupReadOnly(self, path, observed.schemaVersion);
      self.assertReadable();
      return Object.freeze({ kind: "unbound-predecessor", schemaVersion: observed.schemaVersion,
        authorityContentFingerprint: inspection.authorityContentFingerprint });
    }
    if (r.profileBinding === undefined || observed.binding.installationId !== r.profileBinding.installationId
      || observed.binding.profileId !== r.profileBinding.profileId) throw new Error("authority-backup-profile-binding-mismatch");
  }
  if (r.profileBinding === undefined) throw new Error("authority-backup-profile-binding-required");
  return Object.freeze({ kind: "profile", binding: r.profileBinding });
}

function profileMaintenanceSchemaVersion(self: RuntimeAdmission): MaintenanceAuthoritySchemaVersion {
  const r = recordOf(self);
  if (r.repairSchemaVersion !== undefined) { self.assertLive(); return r.repairSchemaVersion; }
  self.assertLive();
  if (r.flatBackup !== undefined) return 6;
  const backup = r.readyUpgrade;
  if (r.scope === "stopped-control-inventory" && r.stoppedControlInventory !== undefined) return requireStoppedControlProfileInventory(r.stoppedControlInventory.claim).schemaVersion;
  if (backup === undefined) return CURRENT_AUTHORITY_SCHEMA_VERSION;
  const observed = readProfileDatabaseBinding(backup.copyPath ?? backup.sourcePath);
  if (backup.sourceSchemaVersion === 6) {
    if (observed.state !== "unbound" || observed.schemaVersion !== 6) throw new Error("existing-data-owner-source-changed");
    return 6;
  }
  if (observed.state !== "bound" || !isOpenableAuthoritySchemaVersion(observed.schemaVersion) || observed.binding.installationId !== self.profileBinding.installationId
    || observed.binding.profileId !== self.profileBinding.profileId) throw new Error("profile-stopped-upgrade-binding-changed");
  return observed.schemaVersion;
}

export function backupMembers(self: RuntimeAdmission) {
  return {
    assertStoppedAuthorityBackup: (path: string, processLockRoot: string) => { assertStoppedAuthorityBackup(self, path, processLockRoot); },
    flatBackupTiming: () => flatBackupTiming(self),
    assertAuthorityBackupWrite: (path: string) => { assertAuthorityBackupWrite(self, path); },
    assertAuthorityBackupSource: (path: string, sourceFingerprint: string) => { assertAuthorityBackupSource(self, path, sourceFingerprint); },
    authorityBackupExpectedSource: () => authorityBackupExpectedSource(self),
    profileMaintenanceSchemaVersion: () => profileMaintenanceSchemaVersion(self),
  };
}
