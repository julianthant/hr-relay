import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { isOpenableAuthoritySchemaVersion } from "../../../models/config/authority-schema-versions.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { lstatMaybe } from "../admission/process-root.js";
import type { LoginPersonBackup, StoppedLoginPlan, VerifiedLoginPersonBackup } from "../admission/stopped-login-plan.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { inspectAuthorityBackupReadOnly, openAuthorityBackupSourceReadOnly } from "../sqlite/backup-inspection.js";
import { AuthorityBackupService, backupLogPaths, verifyStoppedBackupManifestAtPath } from "../sqlite/backup-service.js";
import { readProfileDatabaseBinding } from "../sqlite/profile-local-databases.js";
import { proveProfileRootsUnused } from "./process-closure.js";

type BackupInput = Readonly<{
  plan: StoppedLoginPlan;
  lifetime: RuntimeLifetimeLock;
  restore: OfflineMaintenanceOperation;
  admit: (profileId: string) => RuntimeAdmission;
}>;
function fail(reason: string): never { throw new Error(`runtime-control: ${reason}`); }

async function createBackup(admission: RuntimeAdmission, profileId: string, plan: StoppedLoginPlan): Promise<LoginPersonBackup> {
  const directory = plan.backupDirectory(admission.stateRoot);
  const path = join(admission.stateRoot, "state.db");
  admission.checks.assertReadOnlyAuthorityDatabase(path);
  const sourceIdentity = sourceIdentityOf(path);
  const observed = readProfileDatabaseBinding(path), expected = admission.profileBinding;
  if (observed.state !== "bound" || !isOpenableAuthoritySchemaVersion(observed.schemaVersion)
    || observed.binding.installationId !== expected.installationId || observed.binding.profileId !== profileId) fail("profile-login-upgrade-backup-source-mismatch");
  const source = openAuthorityBackupSourceReadOnly(admission, path, 250, observed.schemaVersion);
  let manifestName: string | undefined;
  let primary: { error: unknown } | undefined;
  try {
    const report = await new AuthorityBackupService(admission, source, { directory })
      .request({ trigger: "schema-migration", requiredGeneration: source.getMeta().authorityGeneration });
    const manifest = report.manifests.at(-1);
    if (manifest === undefined || manifest.manifestVersion !== 4) fail("profile-login-upgrade-verified-authority-backup-required");
    manifestName = `${manifest.backupFileName}.manifest.json`;
  } catch (error) { primary = { error }; }
  closeBackupSource(admission, source, primary);
  if (manifestName === undefined) fail("profile-login-upgrade-verified-authority-backup-required");
  if (sourceIdentityOf(path) !== sourceIdentity) fail("profile-login-upgrade-backup-source-mismatch");
  return { profileId, manifestName, manifestDigest: plan.manifestDigest(join(directory, manifestName)), sourceIdentity };
}

function closeBackupSource(admission: RuntimeAdmission, source: ReturnType<typeof openAuthorityBackupSourceReadOnly>,
  primary: { error: unknown } | undefined): void {
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) {
    throw retainAuthoritySourceClosure([primary.error], { admission, backupSource: source });
  }
  try { source.close(); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission, backupSource: source });
    }
    if (primary !== undefined) throw new AggregateError([primary.error, error], "profile-login-upgrade-source-close-failed", { cause: error });
    throw error;
  }
  if (primary !== undefined) throw primary.error;
}

const sqliteMembers = (path: string) => [path, path + "-wal", path + "-shm", path + "-journal"];

function fileIdentities(members: readonly string[]): string {
  return JSON.stringify(members.map(member => {
    const stat = lstatSync(member, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
  }));
}

const sourceFiles = (path: string) => fileIdentities([dirname(path), ...sqliteMembers(path)]);

function sourceIdentityOf(path: string): string {
  const members = [...sqliteMembers(path), ...PROFILE_LOG_FILES.map(name => join(dirname(path), name))];
  return createHash("sha256").update(fileIdentities(members)).digest("hex");
}

function verifyBackup(admission: RuntimeAdmission, plan: StoppedLoginPlan, backup: LoginPersonBackup): VerifiedLoginPersonBackup {
  const directory = plan.backupDirectory(admission.stateRoot);
  const path = join(directory, backup.manifestName);
  if (!lstatMaybe(path) || plan.manifestDigest(path) !== backup.manifestDigest) fail("profile-login-upgrade-verified-authority-backup-required");
  const { manifest, backupPath } = verifyStoppedBackupManifestAtPath(admission, path);
  if (manifest.manifestVersion !== 4) fail("profile-login-upgrade-backup-source-mismatch");
  const database = join(admission.stateRoot, "state.db");
  const members = [backupPath, ...(manifest.logFiles === undefined ? [] : backupLogPaths(backupPath))];
  const identity = sourceFiles(database), backupIdentity = members.map(sourceFiles);
  if (sourceIdentityOf(database) !== backup.sourceIdentity) fail("profile-login-upgrade-backup-source-mismatch");
  const source = inspectAuthorityBackupReadOnly(admission, database, manifest.schemaVersion);
  if (source.profileId !== backup.profileId || source.installationId !== admission.profileBinding.installationId
    || source.authorityContentFingerprint !== manifest.authorityContentFingerprint || source.authorityGeneration !== manifest.authorityGeneration
    || plan.manifestDigest(path) !== backup.manifestDigest) fail("profile-login-upgrade-backup-source-mismatch");
  const assertSource = () => {
    if (sourceFiles(database) !== identity || sourceIdentityOf(database) !== backup.sourceIdentity) fail("profile-login-upgrade-backup-source-mismatch");
    if (members.some((member, index) => sourceFiles(member) !== backupIdentity[index]) || !lstatMaybe(path)
      || plan.manifestDigest(path) !== backup.manifestDigest) fail("profile-login-upgrade-verified-authority-backup-required");
  };
  assertSource();
  return { backup, admission, assertSource };
}

export async function backUpAndConvertStoppedLogin({ plan, admit, lifetime, restore }: BackupInput): Promise<void> {
  const admissions: RuntimeAdmission[] = [];
  let retain = false;
  try {
    proveProfileRootsUnused(plan.roots);
    for (const profileId of plan.profileIds) admissions.push(admit(profileId));
    const backups = plan.backups ?? await createBackups(admissions, plan);
    if (backups.length !== plan.profileIds.length) fail("profile-login-upgrade-backup-membership-changed");
    proveProfileRootsUnused(plan.roots);
    const verified = backups.map((backup, index) => {
      const admission = admissions[index];
      if (admission === undefined || backup.profileId !== plan.profileIds[index]) fail("profile-login-upgrade-backup-membership-changed");
      return verifyBackup(admission, plan, backup);
    });
    plan.publish(verified);
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    if (retain) {
      lifetime.retainSourceClosure(error);
      throw retainAuthoritySourceClosure([error], { admission: admissions, restore });
    }
    throw error;
  } finally {
    if (!retain) for (const admission of admissions) admission.release();
  }
}

async function createBackups(admissions: readonly RuntimeAdmission[], plan: StoppedLoginPlan) {
  const backups: LoginPersonBackup[] = [];
  for (const [index, admission] of admissions.entries()) {
    const profileId = plan.profileIds[index];
    if (profileId === undefined) fail("profile-login-upgrade-backup-membership-changed");
    backups.push(await createBackup(admission, profileId, plan));
  }
  return backups;
}
