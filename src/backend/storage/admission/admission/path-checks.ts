import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileStatus } from "../../file-identity.js";
import { privatePathRejects } from "../../private-path.js";
import type { RuntimeAdmission } from "../admission.js";
import { requireStoppedControlProfileInventory } from "../installation.js";
import { AuthorityBackupWriteName, recordOf, within, type AdmissionRecord } from "./admission-record.js";
import { assertAuthorityOpenMode, assertCheckpointOnlyDatabase, assertCredentialRead, assertExclusive, assertProfileInitialization, assertReadLanePath,
  isFlatBackup, isInstallation, isProfileInitialization, readLaneFacet } from "./liveness-scope.js";

const AUTHORITY_BACKUP_COPY = /^(?:\.authority-[0-9a-f-]{36}\.sqlite\.tmp|authority-g\d+-\d+-[0-9a-f-]{36}(?:\.shutdown|\.session)?\.sqlite)$/u;

export interface AdmissionChecks {
  assertExclusive(): void;
  assertCredentialRead(): void;
  assertCheckpointOnlyDatabase(path: string): void;
  assertAuthorityOpenMode(openMode: string): void;
  isProfileInitialization(): boolean;
  assertProfileInitialization(): void;
  isFlatBackup(): boolean;
  isInstallation(): boolean;
  assertStorageRootsSafe(): void;
  assertAuthorityDatabase(path: string): void;
  assertReadOnlyAuthorityDatabase(path: string): void;
  assertStateRoot(path: string): void;
  withStatePaths<T>(walk: (assertPath: (path: string) => void) => T): T;
  assertArtifactRoot(path: string): void;
  observeDashboardReadCustody(path: string): (() => boolean) | undefined;
}

export function createChecks(self: RuntimeAdmission): AdmissionChecks {
  const checks: AdmissionChecks = {
    assertExclusive: () => { assertExclusive(self); },
    assertCredentialRead: () => { assertCredentialRead(self); },
    assertCheckpointOnlyDatabase: path => { assertCheckpointOnlyDatabase(self, path); },
    assertAuthorityOpenMode: openMode => { assertAuthorityOpenMode(self, openMode); },
    isProfileInitialization: () => isProfileInitialization(self),
    assertProfileInitialization: () => { assertProfileInitialization(self); },
    isFlatBackup: () => isFlatBackup(self),
    isInstallation: () => isInstallation(self),
    assertStorageRootsSafe: () => { assertStorageRootsSafe(self); },
    assertAuthorityDatabase: path => { assertAuthorityDatabase(self, path); },
    assertReadOnlyAuthorityDatabase: path => { assertReadOnlyAuthorityDatabase(self, path); },
    assertStateRoot: path => { assertStateRoot(self, path); },
    withStatePaths: walk => withStatePaths(self, walk),
    assertArtifactRoot: path => { assertArtifactRoot(self, path); },
    observeDashboardReadCustody: path => observeDashboardReadCustody(self, path),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(checks) : checks);
}

function observeDashboardReadCustody(self: RuntimeAdmission, path: string): (() => boolean) | undefined {
  const record = recordOf(self);
  if (record.scope !== "profile" || path !== join(record.stateRoot, "state.db")) throw new Error("profile-database-open-source-changed");
  if (process.platform === "win32") return undefined;
  const parent = record.profileParent;
  if (parent === undefined) return undefined;
  const unchanged = record.authority.observeDashboardReadCustody?.(path);
  if (unchanged === undefined) return undefined;
  const lifetime = parent.lifetime;
  const parentRecord = recordOf(parent);
  return () => {
    if (record.released || parentRecord.released) throw new Error("runtime-admission: missing or released admission");
    lifetime.assertRuntimeAvailable();
    return unchanged();
  };
}

export function assertSyntheticDirectory(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("runtime-admission: fixture path must be absolute");
  const temp = [resolve(tmpdir()), realpathSync(tmpdir())].find((candidate) => within(candidate, path) && path !== candidate);
  if (temp === undefined) throw new Error("runtime-admission: fixture must be beneath system temp");
  let ancestor = path;
  while (ancestor !== temp) {
    const info = fileStatus(ancestor, true);
    if (info !== undefined && (!info.isDirectory() || info.isSymbolicLink()
      || privatePathRejects(ancestor, info, "group-write"))) {
      throw new Error("runtime-admission: unsafe synthetic fixture ancestor");
    }
    if (lstatSync(join(ancestor, ".tracker/control"), { throwIfNoEntry: false }) !== undefined
      || lstatSync(join(ancestor, ".runtime-owner.json"), { throwIfNoEntry: false }) !== undefined
      || lstatSync(join(ancestor, ".runtime-source-fence.json"), { throwIfNoEntry: false }) !== undefined) {
      throw new Error("runtime-admission: fixture overlaps installation witness");
    }
    ancestor = dirname(ancestor);
  }
}

function assertActiveRootSafe(path: string): void {
  let component = parse(path).root;
  for (const part of relative(component, path).split(/[\\/]/u)) {
    if (part === "") continue;
    component = join(component, part);
    const info = fileStatus(component);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("runtime-admission: storage root path changed shape");
  }
  const root = fileStatus(path);
  if (privatePathRejects(path, root, "group-write")) {
    throw new Error("runtime-admission: storage root ownership changed");
  }
}

function assertPhysicalStorageRootsSafe(self: RuntimeAdmission): void {
  const r = recordOf(self);
  if (r.scope === "synthetic" || r.scope === "synthetic-verified-copy" || r.scope === "synthetic-stopped-staged") {
    if (r.stateRoot !== ":memory:") assertSyntheticDirectory(r.stateRoot);
    if (r.artifactRoot !== ":memory:") assertSyntheticDirectory(r.artifactRoot);
    return;
  }
  assertActiveRootSafe(r.stateRoot);
  assertActiveRootSafe(r.artifactRoot);
}

function assertStorageRootsSafe(self: RuntimeAdmission): void {
  self.assertLive();
  assertPhysicalStorageRootsSafe(self);
}

function assertAuthorityDatabase(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  if (r.scope === "read-lane") { assertReadLanePath(self, path); return; }
  if (r.scope === "installation") throw new Error("profile-bound-authority-required");
  if (r.scope === "profile-initialization" || r.scope === "profile-upgrade") self.assertReadable();
  else if (r.scope === "adoption-initialization") self.assertLive();
  else self.assertWritable();
  assertStorageRootsSafe(self);
  if (path === ":memory:" && r.scope !== "adoption-initialization"
    && r.scope !== "profile-initialization" && r.scope !== "profile-upgrade" && r.scope !== "profile") return;
  if (!r.authorityDatabasePaths.has(path === ":memory:" ? path : resolve(path))) throw new Error("runtime-admission: authority database path is outside admission");
}

function assertReadOnlyAuthorityDatabase(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  if (r.scope === "read-lane") { assertReadLanePath(self, path); return; }
  self.assertReadable();
  if (r.scope === "stopped-incomplete-profile-inventory" && resolve(path) !== join(r.stateRoot, "state.db")) throw new Error("profile-incomplete-inventory-path-refused");
  if (r.scope === "stopped-control-inventory" && path === ":memory:") throw new Error("profile-control-upgrade-inspection-path-refused");
  if (r.flatBackup !== undefined && path !== r.flatBackup.sourcePath) throw new Error("flat-archive-database-path-refused");
  assertUpgradeCopyPath(r, path);
  if (r.scope === "profile-pending-logout-inventory") {
    if (path === ":memory:" || r.pendingLogout?.copyPath !== undefined && path !== r.pendingLogout.copyPath) throw new Error("profile-pending-logout-path-refused");
  }
  if (r.scope === "adoption-initialization") {
    throw new Error("runtime-admission: inspection database authority unavailable");
  }
  assertPhysicalStorageRootsSafe(self);
  assertKnownReadOnlyPath(self, r, path);
}

function assertUpgradeCopyPath(r: AdmissionRecord, path: string): void {
  const backup = r.readyUpgrade;
  if (backup === undefined) return;
  if (path === ":memory:" || backup.copyPath !== undefined && path !== backup.copyPath) throw new Error("profile-stopped-upgrade-path-refused");
  if (backup.copyPath === undefined && path !== backup.sourcePath
    && (dirname(path) !== join(r.stateRoot, "backups", "authority")
      || !AUTHORITY_BACKUP_COPY.test(path.slice(dirname(path).length + 1)))) throw new Error("profile-stopped-upgrade-path-refused");
}

function assertKnownReadOnlyPath(self: RuntimeAdmission, r: AdmissionRecord, path: string): void {
  if (path === ":memory:"
    && r.scope !== "profile-maintenance" && r.scope !== "profile" && r.scope !== "profile-restore" && r.scope !== "profile-initialization" && r.scope !== "profile-upgrade") return;
  const checked = resolve(path);
  if (r.authorityDatabasePaths.has(checked)) return;
  if (r.scope === "adoption-inspection") throw new Error("runtime-admission: adoption inspection path is outside known default authority");
  const parent = dirname(checked);
  if (parent === join(r.stateRoot, "backups", "suspects") && /^suspect-\d{17}-[0-9a-f-]{36}\.sqlite$/u.test(checked.slice(parent.length + 1))) return;
  if (parent === join(r.stateRoot, "backups", "authority") && AUTHORITY_BACKUP_COPY.test(checked.slice(parent.length + 1))) {
    assertStateRoot(self, parent);
    return;
  }
  throw new Error("runtime-admission: read-only authority database path is outside admission");
}

function assertStateRoot(self: RuntimeAdmission, path: string): void {
  self.assertLive();
  assertStatePath(self, path);
}

function withStatePaths<T>(self: RuntimeAdmission, walk: (assertPath: (path: string) => void) => T): T {
  self.assertLive();
  let open = true;
  try {
    const result = walk(path => { if (!open) throw new Error("runtime-admission: state path walk closed"); assertStatePath(self, path); });
    self.assertLive();
    return result;
  } finally { open = false; }
}

function assertStatePath(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  if (stoppedControlBackupPath(self, path)) return;
  if (r.readyUpgrade?.copyPath !== undefined && path !== r.readyUpgrade.copyPath) throw new Error("profile-stopped-upgrade-path-refused");
  if (r.pendingLogout?.copyPath !== undefined && path !== r.pendingLogout.copyPath) throw new Error("profile-pending-logout-path-refused");
  assertScopedStatePath(r, path);
  assertPhysicalStorageRootsSafe(self);
  if (r.scope === "adoption-initialization" && ![r.stateRoot, join(r.stateRoot, "state.db")].includes(resolve(path))) {
    throw new Error("runtime-admission: fresh initialization path is outside database authority");
  }
  if (!within(r.stateRoot, resolve(path))) throw new Error("runtime-admission: state path is outside admission");
}

function assertScopedStatePath(r: AdmissionRecord, path: string): void {
  if (r.scope === "profile-settlement" && resolve(path) !== r.stateRoot && !within(join(r.stateRoot, "credentials"), resolve(path))) throw new Error("profile-settlement-path-refused");
  if (r.scope === "profile-upgrade" && resolve(path) !== r.stateRoot && resolve(path) !== join(r.stateRoot, "state.db")
    && !within(join(r.stateRoot, "backups", "authority"), resolve(path))) throw new Error("profile-stopped-upgrade-path-refused");
}

function assertArtifactRoot(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  self.assertReadable();
  if (r.scope === "profile-layout" || r.readyUpgrade?.purpose === "layout") throw new Error("fixed-layout-artifact-mutation-refused");
  if (r.flatBackup !== undefined) throw new Error("flat-backup-artifact-refused");
  if (r.scope === "stopped-control-inventory" || r.scope === "stopped-incomplete-profile-inventory") throw new Error("profile-control-upgrade-artifact-refused");
  if (r.scope === "profile-pending-logout-inventory") throw new Error("profile-pending-logout-write-refused");
  if (r.scope === "adoption-initialization") throw new Error("runtime-admission: fresh initialization cannot write artifacts");
  assertPhysicalStorageRootsSafe(self);
  if (!within(r.artifactRoot, resolve(path))) throw new Error("runtime-admission: artifact path is outside admission");
}

export function stoppedControlBackupPath(self: RuntimeAdmission, path: string): boolean {
  const r = recordOf(self);
  if (r.scope !== "stopped-control-inventory" || r.stoppedControlInventory === undefined) return false;
  const source = requireStoppedControlProfileInventory(r.stoppedControlInventory.claim), directory = source.backupDirectory;
  return isAbsolute(path) && resolve(path) === path && (path === directory || dirname(path) === directory
    && AuthorityBackupWriteName.test(basename(path)));
}
