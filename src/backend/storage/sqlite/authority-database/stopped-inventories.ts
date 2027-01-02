import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AUTHORITY_TABLE_REGISTRY, type AuthorityTableName } from "../../../../models/config/authority.js";
import { initialSettingsFileRecord } from "../../../../models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../../models/config/snapshot.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { requireRuntimeAdmission } from "../../admission/admission-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../../admission/process-root.js";
import { provedAbsentWriteAttempts } from "../../../../rules/write-safety/settled-absence.js";
import { withOperationProof } from "../../configuration/credential-safe-file.js";
import { inspectionTableNames, readIntPragma, readMetaRow } from "../authority-connection.js";
import { timelineEvidenceRepositories } from "../authority-run-evidence.js";
import { inspectNativeAuthority } from "../authority-inspection.js";
import { browserProfileInventory, maintenanceInventory, readManagedArtifactReferencesFromDatabase, requireStoppedUpgradeSource, sessionLeaseInventory } from "../authority-stopped-reads.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, OPENABLE_AUTHORITY_SCHEMA_VERSIONS } from "../migrations.js";
import { nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";
import { readAppSettings } from "../settings-storage.js";
import { hasOnlyInitialWorkbookType } from "../workbook-migrations.js";

type TableCount = Readonly<{ table: AuthorityTableName; count: number }>;
type AppSettings = NonNullable<ReturnType<typeof readAppSettings>>;
type ActiveSettings = NonNullable<AppSettings["active"]>;
type ConfigSnapshot = z.output<typeof ConfigSnapshotRecordSchema>;

const TableCountRowSchema = z.strictObject({ count: z.number().int().safe().nonnegative() });
const INITIALIZATION_TABLES = new Set<AuthorityTableName>(["settings", "commands", "command_audits", "settings_snapshots"]);

function tableCounts(database: DatabaseSync): readonly TableCount[] {
  return Object.freeze(AUTHORITY_TABLE_REGISTRY.map(table => Object.freeze({ table: table.name,
    count: TableCountRowSchema.parse(database.prepare(`SELECT COUNT(*) AS count FROM ${table.name}`).get()).count })));
}

function snapshotMismatch(snapshot: ConfigSnapshot, initial: AppSettings["initialization"], active: ActiveSettings): boolean {
  return snapshot.revision !== 1 || snapshot.capturedBy !== LOCAL_OPERATOR_ACTOR_ID
    || snapshot.configSnapshotId === initial.configSnapshotId && (snapshot.fingerprint !== initial.configFingerprint || snapshot.capturedAt !== initial.initializedAt)
    || snapshot.configSnapshotId === active.configSnapshotId && (snapshot.fingerprint !== active.configFingerprint || snapshot.capturedAt !== active.activatedAt);
}

function initialSettingsOnly(settings: AppSettings | undefined): settings is AppSettings & { active: ActiveSettings } {
  const active = settings?.active;
  return settings !== undefined && settings.saved === null && active != null
    && canonicalJsonStringify(settings.initialization.settings) === canonicalJsonStringify(initialSettingsFileRecord())
    && active.settingsRevision === 1 && active.settingsFingerprint === settings.initialization.settings.settingsFingerprint;
}

function initializationOnly(database: DatabaseSync): boolean {
  const settings = readAppSettings(database);
  if (!initialSettingsOnly(settings)) return false;
  const initial = settings.initialization, active = settings.active;
  const command = z.object({ parent_id: z.null(), state: z.literal("succeeded"), outcome_json: z.string() })
    .parse(database.prepare("SELECT * FROM commands WHERE id=?").get(initial.commandId));
  const audit = nativeOrdinaryRecordFromRow("command_audits", database.prepare("SELECT * FROM command_audits WHERE id=?").get(initial.auditId));
  if (canonicalJsonStringify(JSON.parse(command.outcome_json)) !== canonicalJsonStringify(audit)) throw new Error("profile-incomplete-inventory-initialization-mismatch");
  const snapshots = database.prepare("SELECT * FROM settings_snapshots ORDER BY id").all()
    .map(row => ConfigSnapshotRecordSchema.parse(nativeOrdinaryRecordFromRow("settings_snapshots", row)));
  const endpoints = new Set([initial.configSnapshotId, active.configSnapshotId]);
  for (const snapshot of snapshots) {
    if (!endpoints.has(snapshot.configSnapshotId)) throw new Error("profile-incomplete-inventory-snapshot-unbound");
    if (snapshotMismatch(snapshot, initial, active)) throw new Error("profile-incomplete-inventory-snapshot-mismatch");
  }
  return snapshots.length === endpoints.size && active.generation === snapshots.length;
}

function incompleteInventory(owner: RuntimeAdmission, database: DatabaseSync) {
  const inspection = inspectNativeAuthority(database, CURRENT_AUTHORITY_SCHEMA_VERSION), binding = owner.profileBinding;
  if (inspection.installationId !== binding.installationId || inspection.profileId !== binding.profileId) throw new Error("profile-incomplete-inventory-binding-mismatch");
  const names = inspectionTableNames(database), expected = AUTHORITY_TABLE_REGISTRY.map(table => table.name).sort();
  if (canonicalJsonStringify(names) !== canonicalJsonStringify(expected)) throw new Error("profile-incomplete-inventory-schema-mismatch");
  const counts = tableCounts(database);
  const artifactReferenceCount = readManagedArtifactReferencesFromDatabase(database, owner.artifactRoot).length;
  const initialWorkbookTypeOnly = hasOnlyInitialWorkbookType(database);
  const pristineTable = (row: TableCount) => row.table === "database_states" || row.table === "database_upgrades"
    || (row.table === "workbook_types" ? initialWorkbookTypeOnly : row.count === 0);
  const pristine = counts.every(pristineTable) && artifactReferenceCount === 0;
  const empty = pristine || artifactReferenceCount === 0
    && counts.every(row => pristineTable(row) || INITIALIZATION_TABLES.has(row.table))
    && counts.every(row => !["settings", "commands", "command_audits"].includes(row.table) || row.count === 1)
    && initializationOnly(database);
  owner.stopped.assertStoppedIncompleteProfileInventory();
  return Object.freeze({ authorityGeneration: inspection.authorityGeneration, counts, artifactReferenceCount, empty });
}

export function readIncompleteOnboardingInventory(admission: RuntimeAdmission) {
  const owner = requireRuntimeAdmission(admission), path = join(owner.stateRoot, "state.db");
  owner.stopped.assertStoppedIncompleteProfileInventory();
  return withAuthorityDatabaseReadOnly(owner, path, database => incompleteInventory(owner, database));
}

function readBoundProfileInventory<Result>(admission: RuntimeAdmission,
  read: (database: DatabaseSync, inspection: ReturnType<typeof inspectNativeAuthority>, artifactRoot: string) => Result): Result {
  const owner = requireRuntimeAdmission(admission), path = join(owner.stateRoot, "state.db");
  owner.assertLive();
  return withAuthorityDatabaseReadOnly(owner, path, database => {
    const inspection = inspectNativeAuthority(database, owner.upgrade.profileMaintenanceSchemaVersion());
    const binding = inspection.schemaVersion === 6 ? undefined : owner.profileBinding;
    if (inspection.schemaVersion === 6
      ? inspection.installationId !== undefined || inspection.profileId !== undefined
      : inspection.installationId !== binding?.installationId || inspection.profileId !== binding?.profileId) throw new Error("profile-maintenance-binding-mismatch");
    return read(database, inspection, owner.artifactRoot);
  });
}

export function readProfileMaintenanceInventory(admission: RuntimeAdmission) {
  return readBoundProfileInventory(admission, (database, inspection, artifactRoot) => {
    const facts = maintenanceInventory(database, inspection, artifactRoot);
    if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) return facts;
    const { writeAttempts } = timelineEvidenceRepositories(database);
    const attempts = provedAbsentWriteAttempts({ readWriteAttempt: id => writeAttempts.get(id) }, facts.writeIntents);
    return attempts.length === 0 ? facts : Object.freeze({ ...facts, provedAbsentWriteAttempts: attempts });
  });
}

export function readProfileSessionLeases(admission: RuntimeAdmission) {
  return readBoundProfileInventory(admission, (database, inspection) => sessionLeaseInventory(database, inspection.schemaVersion));
}

export function readProfileRestoreBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, restore: OfflineMaintenanceOperation) {
  const owner = requireRuntimeAdmission(admission), path = join(owner.stateRoot, "state.db");
  const assertHeld = () => {
    owner.stopped.assertStoppedProfile(restore);
    const context = owner.readInstallationContext();
    if (context === undefined) throw new Error("profile-restore-context-required");
    owner.machine.assertFixedProcessLockRoot(context.workspace, processLockRoot);
    assertOfflineMaintenanceForProcessRoot(restore, processLockRoot);
  };
  assertHeld();
  return withAuthorityDatabaseReadOnly(owner, path, database => {
    const version = readIntPragma(database, "user_version"), meta = readMetaRow(database), binding = owner.profileBinding;
    if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID
      || version !== owner.upgrade.profileMaintenanceSchemaVersion() || meta.schema_version !== version
      || meta.installation_id !== binding.installationId || meta.profile_id !== binding.profileId) {
      throw new Error("profile-maintenance-binding-mismatch");
    }
    const custody = Object.freeze(browserProfileInventory(database, version));
    assertHeld();
    return custody;
  });
}

export function readRestoreCandidateInventory(owner: RuntimeAdmission, copy: RuntimeAdmission, path: string, operation: OfflineMaintenanceOperation) {
  owner.stopped.assertStoppedProfile(operation); copy.checks.assertReadOnlyAuthorityDatabase(path);
  return withAuthorityDatabaseReadOnly(copy, path, database => {
    const version = readIntPragma(database, "user_version"), meta = readMetaRow(database), binding = owner.profileBinding;
    if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID || !OPENABLE_AUTHORITY_SCHEMA_VERSIONS.includes(version)
      || meta.schema_version !== version || meta.installation_id !== binding.installationId || meta.profile_id !== binding.profileId) throw new Error("restore-candidate-binding-mismatch");
    const facts = Object.freeze(browserProfileInventory(database, version));
    owner.stopped.assertStoppedProfile(operation); return facts;
  });
}

export function readStoppedBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, clock: Clock) {
  return withOperationProof(() => {
    const owner = requireRuntimeAdmission(admission), path = join(owner.stateRoot, "state.db");
    requireStoppedUpgradeSource(owner, path, processLockRoot, clock, true);
    return withAuthorityDatabaseReadOnly(owner, path, database => {
      const inspection = inspectNativeAuthority(database, readIntPragma(database, "user_version"));
      if (inspection.installationId !== undefined && (inspection.installationId !== owner.profileBinding.installationId
        || inspection.profileId !== owner.profileBinding.profileId)) throw new Error("profile-maintenance-binding-mismatch");
      return Object.freeze(browserProfileInventory(database, inspection.schemaVersion));
    });
  });
}
