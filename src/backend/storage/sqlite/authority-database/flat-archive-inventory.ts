import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { initialSettingsFileRecord } from "../../../../models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../../models/config/snapshot.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { offlineMaintenanceWorkspace, type OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../../admission/process-root.js";
import { readIntPragma, readMetaRow } from "../authority-connection.js";
import { QuickCheckRowSchema, assertNativeSchema } from "../authority-inspection.js";
import { AUTHORITY_APPLICATION_ID } from "../migrations.js";
import { nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { convertSettingsRecordRow } from "../settings-record-conversion.js";
import { readAppSettings } from "../settings-storage.js";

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
