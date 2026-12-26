import type { AuthoritySession } from "./session.js";
import { assertSettledLogoutSource } from "./pending-logout-custody.js";
import { fileStatus } from "../../file-identity.js";
import { privatePathRejects } from "../../private-path.js";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ArtifactRef } from "../../../../models/artifacts/artifacts.js";
import type { LogoutOperation } from "../../../../models/profiles/profile.js";
import { ArtifactIdSchema } from "../../../../rules/identity/ids.js";
import { authorityUpgradeJournalOf } from "../../../../rules/storage/upgrade-journal.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { InstallationLease } from "../../admission/installation.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { reclaimDiagnosticStages } from "../../artifacts/content-addressed-artifact-writer.js";
import { withOperationProof } from "../../configuration/credential-safe-file.js";
import { readFixedLayoutIntent, type FixedLayoutActivation } from "../../maintenance/fixed-layout.js";
import { retainAuthoritySourceClosure } from "../../source-closure.js";
import { existingDatabaseLocation, readIntPragma } from "../authority-connection.js";
import { authorityContentFingerprint, inspectNativeAuthority, inspectNormalAuthority } from "../authority-inspection.js";
import { readManagedArtifactReferencesFromDatabase, requireStoppedUpgradeSource, withDirectReaderAdmission } from "../authority-stopped-reads.js";
import { convertedLogoutOperation, migrateStoppedAuthority, readAuthorityUpgradeJournal, readAuthorityUpgradeRecords, startupLogoutConversionBrand,
  startupLogoutConversions, type StartupLogoutConversion } from "../authority-upgrades.js";
import type { VerifiedBackup } from "../backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS, deriveAuthorityUpgradePlanDigest } from "../migrations.js";
import { withAuthorityDatabaseReadOnly, withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";

type VerifyBackup = (admission: RuntimeAdmission, path: string) => VerifiedBackup;
type ConvertLogout = (admission: RuntimeAdmission, operation: LogoutOperation, verifyBackup: VerifyBackup) => LogoutOperation | undefined;
type OpenLayoutSource = (path: string, clock: Clock) => Readonly<{
  resource: object;
  close: () => void;
  classify: (plan: FixedLayoutActivation, backupPath: string) => "prestate" | "committed";
  fingerprint: () => string;
}>;
type StoppedSource = Readonly<{ admission: RuntimeAdmission; path: string; processLockRoot: string; clock: Clock }>;
type InspectStopped = (source: StoppedSource) => ReturnType<typeof inspectStoppedUpgrade>;

export function inspectStoppedUpgrade(input: StoppedSource & { snapshotLifetime?: "operation" | "reader" }) {
  const { admission, path, processLockRoot, clock, snapshotLifetime = "operation" } = input;
  return withDirectReaderAdmission(admission, () => withOperationProof(() => {
    requireStoppedUpgradeSource(admission, path, processLockRoot, clock, true);
    return withReadonlyAuthoritySnapshot(path, database => inspectNativeAuthority(database, readIntPragma(database, "user_version")), undefined, snapshotLifetime);
  }));
}

export function upgradeStopped(input: StoppedSource & { expectedFingerprint?: string | undefined; backup?: VerifiedBackup | undefined; verifyBackup?: VerifyBackup | undefined }, inspect: InspectStopped) {
  const { admission, path, processLockRoot, clock, expectedFingerprint, backup, verifyBackup } = input;
  requireStoppedUpgradeSource(admission, path, processLockRoot, clock);
  const before = inspect({ admission, path, processLockRoot, clock });
  if (before.schemaVersion === CURRENT_AUTHORITY_SCHEMA_VERSION) return before;
  const database = new DatabaseSync(existingDatabaseLocation(path), { enableForeignKeyConstraints: true, timeout: 250 });
  let result: ReturnType<typeof migrateStoppedAuthority> | undefined;
  let primary: { error: unknown } | undefined;
  try { result = migrateStoppedAuthority(database, clock, admission, path, expectedFingerprint, backup, verifyBackup); }
  catch (error) { primary = { error }; }
  const failures: unknown[] = [];
  try { database.close(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) throw retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], { database });
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("profile-stopped-upgrade-result-unavailable");
  return result;
}

export function compactStopped(input: StoppedSource & { expected: Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }> },
  inspect: InspectStopped): "compacted" | "failed" | undefined {
  const { admission, path, processLockRoot, clock, expected } = input;
  requireStoppedUpgradeSource(admission, path, processLockRoot, clock);
  const database = new DatabaseSync(existingDatabaseLocation(path), { enableForeignKeyConstraints: true, timeout: 250 });
  let outcome: "compacted" | "failed" | undefined;
  let primary: { error: unknown } | undefined;
  try {
    if (readIntPragma(database, "user_version") !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("profile-stopped-compaction-version-refused");
    if (readIntPragma(database, "freelist_count") > 0) {
      try { database.exec("VACUUM"); outcome = "compacted"; } catch { outcome = "failed"; }
    }
  } catch (error) { primary = { error }; }
  const failures: unknown[] = [];
  try { database.close(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) throw retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], { database });
  if (primary !== undefined) throw primary.error;
  if (outcome === undefined) return undefined;
  const after = inspect({ admission, path, processLockRoot, clock });
  if (after.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || after.authorityGeneration !== expected.authorityGeneration
    || after.authorityContentFingerprint !== expected.authorityContentFingerprint) throw new Error("profile-stopped-compaction-authority-changed");
  return outcome;
}

export function readUpgradePhases(database: DatabaseSync) {
  const records = readAuthorityUpgradeRecords(database);
  if (authorityUpgradeJournalOf(records).journal === "empty") return { state: "absent" as const, reason: "journal-empty" as const };
  const phases = records.map(({ phase, fromSchemaVersion, toSchemaVersion, recordedAt }) => ({ phase, fromSchemaVersion, toSchemaVersion, recordedAt }));
  return { state: "available" as const, phases };
}

function publicationReference(database: DatabaseSync, root: string, candidate: ArtifactRef, stages: readonly ArtifactRef[]): boolean | "unresolved" {
  const ids = new Set([candidate.id, ...stages.map(stage => stage.id)]);
  const related = (ref: ArtifactRef) => ref.sha256 === candidate.sha256 || ids.has(ref.id);
  let matched = false;
  let retained = false;
  let conflict = false;
  const references = readManagedArtifactReferencesFromDatabase(database, root, candidate, {
    stages,
    observeId(value) {
      const id = ArtifactIdSchema.parse(value);
      if (id !== candidate.id && ids.has(id)) conflict = true;
    },
    observe(ref, source) {
      if (!related(ref)) return;
      if (ref.sha256 !== candidate.sha256 || ref.id !== candidate.id || ref.bytes !== candidate.bytes || ref.mediaType !== candidate.mediaType) conflict = true;
      else if (source === "stored") matched = true;
      else retained = true;
    },
  });
  if (conflict) return "unresolved";
  if (matched) return true;
  return retained || references.some(related) ? "unresolved" : false;
}

export function reclaimStoppedDiagnostics(input: StoppedSource & { operation: OfflineMaintenanceOperation }): number {
  const { admission, path, processLockRoot, clock, operation } = input;
  requireStoppedUpgradeSource(admission, path, processLockRoot, clock);
  admission.machine.assertOfflineMaintenance(operation);
  return reclaimProfileDiagnostics(admission, operation);
}

export function reclaimShutdownDiagnostics(
  session: Pick<AuthoritySession, "admission" | "database" | "path" | "openedFileIdentity" | "assertOpen">,
  owner: RuntimeAdmission, admission: RuntimeAdmission, operation: OfflineMaintenanceOperation,
) {
  const { database, path, openedFileIdentity } = session;
  admission.checks.assertExclusive();
  session.assertOpen();
  const file = fileStatus(path);
  if (session.admission !== owner || path !== join(admission.stateRoot, "state.db") || database.isTransaction || openedFileIdentity === undefined
    || !file.isFile() || (file.nlink !== 1 && file.nlink !== 1n) || privatePathRejects(path, file, "owner")
    || file.dev !== openedFileIdentity.device || file.ino !== openedFileIdentity.inode) throw new Error("profile-shutdown-source-changed");
  return reclaimDiagnosticStages(admission, (ref, stages) => publicationReference(database, admission.artifactRoot, ref, stages), operation);
}

export function reclaimProfileDiagnostics(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, expected?: LogoutOperation | string) {
  const path = join(admission.stateRoot, "state.db");
  admission.checks.assertExclusive();
  return withAuthorityDatabaseReadOnly(admission, path, database => {
    if (typeof expected === "object") assertSettledLogoutSource(path, expected);
    const version = admission.upgrade.profileMaintenanceSchemaVersion();
    const inspection = version === CURRENT_AUTHORITY_SCHEMA_VERSION ? inspectNormalAuthority(database) : inspectNativeAuthority(database, version);
    const fingerprint = typeof expected === "string" ? expected : expected?.settlement?.after;
    if (expected !== undefined && inspection.authorityContentFingerprint !== fingerprint) {
      throw new Error(typeof expected === "string" ? "profile-stopped-upgrade-source-changed" : "profile-logout-completion-source-changed");
    }
    const binding = admission.profileBinding;
    if (inspection.installationId !== binding.installationId || inspection.profileId !== binding.profileId) throw new Error("profile-maintenance-binding-mismatch");
    return reclaimDiagnosticStages(admission, (ref, stages) => publicationReference(database, admission.artifactRoot, ref, stages), operation);
  });
}

export async function prepareStartupLogoutConversion(admission: RuntimeAdmission, operation: LogoutOperation, convert: ConvertLogout): Promise<StartupLogoutConversion | undefined> {
  const { verifyStoppedBackupManifestAtPath } = await import("../backup-service.js");
  const next = convert(admission, operation, verifyStoppedBackupManifestAtPath);
  if (next === undefined) return undefined;
  const conversion: StartupLogoutConversion = Object.freeze({ [startupLogoutConversionBrand]: true });
  startupLogoutConversions.set(conversion, { admission, operation, next, verifyBackup: verifyStoppedBackupManifestAtPath });
  return conversion;
}

export function consumeStartupLogoutConversion(conversion: StartupLogoutConversion, lease: InstallationLease, convert: ConvertLogout) {
  const source = startupLogoutConversions.get(conversion);
  if (source === undefined) throw new Error("profile-startup-logout-conversion-unissued");
  source.admission.upgrade.assertStartupUpgradeLease(lease);
  if (canonicalJsonStringify(convert(source.admission, source.operation, source.verifyBackup)) !== canonicalJsonStringify(source.next)) throw new Error("profile-startup-logout-source-changed");
  startupLogoutConversions.delete(conversion);
  return { expected: source.operation, next: source.next };
}

export function convertStartupUpgradeLogout(admission: RuntimeAdmission, operation: LogoutOperation,
  verifyBackup: VerifyBackup, openLayoutSource: OpenLayoutSource): LogoutOperation | undefined {
  if (canonicalJsonStringify(admission.upgrade.stoppedUpgradeLogout()) !== canonicalJsonStringify(operation)) throw new Error("profile-startup-upgrade-required");
  const context = admission.readInstallationContext();
  if (context === undefined) throw new Error("profile-startup-installation-required");
  const layout = readFixedLayoutIntent(context.workspace), plan = layout?.phase === "complete" ? layout.profiles.find(plan => plan.profileId === operation.profileId) : undefined;
  if (plan?.logout?.settlement !== undefined && canonicalJsonStringify(plan.logout) === canonicalJsonStringify(operation)) {
    return convertFixedLayoutLogout({ admission, operation, plan, verifyBackup, openLayoutSource });
  }
  return withAuthorityDatabaseReadOnly(admission, join(admission.stateRoot, "state.db"), database => {
    const inspection = inspectNativeAuthority(database), journal = readAuthorityUpgradeJournal(database);
    const record = journal.journal === "settled" ? journal.latestForward : undefined;
    if (record?.startupLogout === undefined
      || canonicalJsonStringify(record.startupLogout.operation) !== canonicalJsonStringify(operation)) return undefined;
    const settlement = operation.settlement;
    if (record.toSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || !UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS.includes(record.fromSchemaVersion)
      || settlement === undefined || record.startupLogout.postimage !== authorityContentFingerprint(database, record.recordKey)) throw new Error("profile-startup-logout-postimage-changed");
    const backup = verifyBackup(admission, record.backup.manifestPath);
    if (backup.manifest.sha256 !== record.backup.sha256 || backup.manifest.authorityContentFingerprint !== record.upgradeId
      || record.planDigest !== deriveAuthorityUpgradePlanDigest(record.fromSchemaVersion, record.upgradeId)) throw new Error("profile-startup-logout-backup-changed");
    return convertedLogoutOperation(operation, record.upgradeId, inspection.authorityContentFingerprint);
  });
}

type FixedLayoutLogout = Readonly<{
  admission: RuntimeAdmission;
  operation: LogoutOperation;
  plan: FixedLayoutActivation;
  verifyBackup: VerifyBackup;
  openLayoutSource: OpenLayoutSource;
}>;

function convertFixedLayoutLogout({ admission, operation, plan, verifyBackup, openLayoutSource }: FixedLayoutLogout): LogoutOperation {
  const backupPath = join(admission.stateRoot, "backups", "authority", plan.backupFileName), manifestPath = `${backupPath}.manifest.json`;
  const backup = verifyBackup(admission, manifestPath);
  if (backup.manifest.sha256 !== plan.backupSha256 || backup.manifest.authorityContentFingerprint !== plan.preAuthorityContentFingerprint) throw new Error("profile-startup-layout-backup-changed");
  const database = openLayoutSource(join(admission.stateRoot, "state.db"), systemClock);
  let result: LogoutOperation | undefined, primary: { error: unknown } | undefined;
  try {
    if (database.classify(plan, backupPath) !== "committed") throw new Error("profile-startup-layout-uncommitted");
    result = convertedLogoutOperation(operation, plan.preAuthorityContentFingerprint, database.fingerprint());
  } catch (error) { primary = { error }; }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database: database.resource, admission }); }
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("profile-startup-layout-result-missing");
  return result;
}
