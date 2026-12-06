import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AUTHORITY_TABLE_REGISTRY, type AuthorityTableName } from "../../../../models/config/authority.js";
import { initialSettingsFileRecord } from "../../../../models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../../models/config/snapshot.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { requireRuntimeAdmission } from "../../admission/admission-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { offlineMaintenanceWorkspace, type OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../../admission/process-root.js";
import { withOperationProof } from "../../configuration/credential-safe-file.js";
import { assertCredentialCopyResourcesClosed } from "../../maintenance/profile-custody.js";
import { inspectionTableNames, readIntPragma, readMetaRow } from "../authority-connection.js";
import { QuickCheckRowSchema, assertNativeSchema, inspectNativeAuthority } from "../authority-inspection.js";
import { browserProfileInventory, flatQueuedRunCancellationInventory, maintenanceInventory, readManagedArtifactReferencesFromDatabase, requireStoppedUpgradeSource } from "../authority-stopped-reads.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, OPENABLE_AUTHORITY_SCHEMA_VERSIONS } from "../migrations.js";
import { nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { withAuthorityDatabaseReadOnly, withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { convertSettingsRecordRow } from "../settings-record-conversion.js";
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

// Whether the only rows are the ones profile initialization wrote, after checking that they agree.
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
    // Intermediate startup snapshots have no retained activation authority.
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
  owner.assertStoppedIncompleteProfileInventory();
  return Object.freeze({ authorityGeneration: inspection.authorityGeneration, counts, artifactReferenceCount, empty });
}

/** Counts a stopped incomplete profile's rows and whether only its initialization wrote any. */
export function readIncompleteOnboardingInventory(admission: RuntimeAdmission) {
  const owner = requireRuntimeAdmission(admission), path = join(owner.stateRoot, "state.db");
  owner.assertStoppedIncompleteProfileInventory();
  return withAuthorityDatabaseReadOnly(owner, path, database => incompleteInventory(owner, database));
}

/** The live profile's maintenance inventory, bound to its installation and profile. */
export function readProfileMaintenanceInventory(admission: RuntimeAdmission) {
  const owner = requireRuntimeAdmission(admission), path = join(owner.stateRoot, "state.db");
  owner.assertLive();
  return withAuthorityDatabaseReadOnly(owner, path, database => {
    const inspection = inspectNativeAuthority(database, owner.profileMaintenanceSchemaVersion());
    const binding = inspection.schemaVersion === 6 ? undefined : owner.profileBinding;
    if (inspection.schemaVersion === 6
      ? inspection.installationId !== undefined || inspection.profileId !== undefined
      : inspection.installationId !== binding?.installationId || inspection.profileId !== binding?.profileId) throw new Error("profile-maintenance-binding-mismatch");
    return maintenanceInventory(database, inspection, owner.artifactRoot);
  });
}

/** The stopped profile's browser custody for a restore, read while the restore holds the profile. */
export function readProfileRestoreBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, restore: OfflineMaintenanceOperation) {
  const owner = requireRuntimeAdmission(admission), path = join(owner.stateRoot, "state.db");
  const assertHeld = () => {
    owner.assertStoppedProfile(restore);
    const context = owner.readInstallationContext();
    if (context === undefined) throw new Error("profile-restore-context-required");
    owner.assertFixedProcessLockRoot(context.workspace, processLockRoot);
    assertOfflineMaintenanceForProcessRoot(restore, processLockRoot);
  };
  assertHeld();
  return withAuthorityDatabaseReadOnly(owner, path, database => {
    const version = readIntPragma(database, "user_version"), meta = readMetaRow(database), binding = owner.profileBinding;
    if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID
      || version !== owner.profileMaintenanceSchemaVersion() || meta.schema_version !== version
      || meta.installation_id !== binding.installationId || meta.profile_id !== binding.profileId) {
      throw new Error("profile-maintenance-binding-mismatch");
    }
    const custody = Object.freeze(browserProfileInventory(database, version));
    assertHeld();
    return custody;
  });
}

/** A restore candidate copy's browser custody, bound to the stopped owner profile. */
export function readRestoreCandidateInventory(owner: RuntimeAdmission, copy: RuntimeAdmission, path: string, operation: OfflineMaintenanceOperation) {
  owner.assertStoppedProfile(operation); copy.assertReadOnlyAuthorityDatabase(path);
  return withAuthorityDatabaseReadOnly(copy, path, database => {
    const version = readIntPragma(database, "user_version"), meta = readMetaRow(database), binding = owner.profileBinding;
    if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID || !OPENABLE_AUTHORITY_SCHEMA_VERSIONS.includes(version)
      || meta.schema_version !== version || meta.installation_id !== binding.installationId || meta.profile_id !== binding.profileId) throw new Error("restore-candidate-binding-mismatch");
    const facts = Object.freeze(browserProfileInventory(database, version));
    owner.assertStoppedProfile(operation); return facts;
  });
}

/** A stopped upgrade source's browser custody. */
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

/** The queued runs a flat native6 database would cancel offline, with their capture digest. */
export async function readFlatQueuedRunCancellation(path: string) {
  return withReadonlyAuthoritySnapshot(path, database => flatQueuedRunCancellationInventory(database, join(dirname(path), "artifacts"), assertCredentialCopyResourcesClosed));
}

function flatArchivePaths(workspace: string, root: string) {
  return { stateRoot: root, artifactRoot: join(root, "artifacts"), browserProfileRoot: join(root, "browsers"),
    duoCredential: join(root, "credentials", "duo-webauthn.json"), reportsDir: join(workspace, "data", "reports"),
    downloadsDir: join(workspace, "data", "downloads"), onboardingDocsDir: join(workspace, "data", "onboarding"),
    i9CheckTrackerPath: join(workspace, "data", "reports", "i9-check-tracker.xlsx") };
}

function flatArchiveSettings(database: DatabaseSync, workspace: string, root: string) {
  const meta = readMetaRow(database);
  if (meta.schema_version !== 6 || meta.installation_id !== undefined || meta.profile_id !== undefined) throw new Error("flat-backup-schema-refused");
  const settings = readAppSettings(database, convertSettingsRecordRow);
  const configSnapshots = database.prepare("SELECT * FROM settings_snapshots ORDER BY id").all()
    .map(row => ConfigSnapshotRecordSchema.parse(nativeOrdinaryRecordFromRow("settings_snapshots", convertSettingsRecordRow("settings_snapshots", row))));
  const expectedPaths = flatArchivePaths(workspace, root);
  if (configSnapshots.some(snapshot => {
    const { duoExtensionDir: _extension, ...paths } = snapshot.config.paths;
    return canonicalJsonStringify(paths) !== canonicalJsonStringify(expectedPaths);
  }) || settings !== undefined && Object.keys((settings.saved?.settings ?? settings.initialization.settings.settings).paths ?? {}).length !== 0) throw new Error("existing-data-flat-custom-paths-unsupported");
  if (settings !== undefined && (settings.active === null || !configSnapshots.some(snapshot => snapshot.configSnapshotId === settings.active?.configSnapshotId
    && snapshot.fingerprint === settings.active.configFingerprint))) throw new Error("existing-data-flat-settings-unavailable");
  return settings;
}

/** A flat archive's settings, after checking its schema, integrity and fixed paths. */
export function readFlatArchiveInventory(path: string, restore: OfflineMaintenanceOperation) {
  const workspace = offlineMaintenanceWorkspace(restore), root = join(workspace, rebuildRuntimeIsolation.stateRoot);
  const assertHeld = () => {
    assertOfflineMaintenanceForProcessRoot(restore, join(workspace, rebuildRuntimeIsolation.processLockRoot));
    if (path !== join(root, "state.db") && (dirname(path) !== join(root, "backups", "authority")
      || !/^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite$/u.test(basename(path)))) throw new Error("flat-archive-database-path-refused");
    requireDatabaseSourcePath(path);
  };
  assertHeld();
  return withReadonlyAuthoritySnapshot(path, database => {
    if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID || readIntPragma(database, "user_version") !== 6) throw new Error("flat-backup-schema-refused");
    assertNativeSchema(database, 6);
    QuickCheckRowSchema.parse(database.prepare("PRAGMA quick_check(1)").get());
    if (database.prepare("PRAGMA foreign_key_check").all().length !== 0) throw new Error("flat-archive-integrity-refused");
    const settings = flatArchiveSettings(database, workspace, root);
    assertHeld();
    return { settings: settings === undefined ? initialSettingsFileRecord().settings : settings.saved?.settings ?? settings.initialization.settings.settings };
  });
}
