import { layoutWitness } from "../../admission/admission/derived-admissions.js";
import { createBulkReservationReads } from "../authority-repositories/command-journal.js";
import { stoppedProfileOwnsCredentialCommand } from "../../configuration/protected-settings-upgrade.js";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { initialSettingsFileRecord } from "../../../../models/config/settings.js";
import { ConfigSnapshotRecordSchema, type ConfigSnapshotRecord } from "../../../../models/config/snapshot.js";
import { CommandAuditRecordSchema, CommandRequestSchema } from "../../../../rules/commands/commands.js";
import { capturedInstantClock, type Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { assertReadableStore, storeOwner } from "../../admission/stopped-store-witness.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { assertLayoutSnapshot, assertMovingLayoutOwner, FixedLayoutActivationSchema, fixedLayoutOutputPaths,
  fixedLayoutSettingsUpdate, readFixedLayoutIntent, type FixedLayoutActivation } from "../../maintenance/fixed-layout.js";
import { retainAuthoritySourceClosure } from "../../source-closure.js";
import { readMetaRow } from "../authority-connection.js";
import { authorityContentFingerprint, inspectOpenDatabase } from "../authority-inspection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { assertFixedLayoutPublications, fixedLayoutAppSettings, fixedLayoutChangedAuthorityTables, fixedLayoutSettingsSnapshots,
  fixedLayoutUnchangedAuthorityFingerprint, FixedLayoutSettingsSnapshotRowSchema } from "../authority-upgrades.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { withVerifiedBackupCopy } from "../verified-backup-copy.js";
import { withReadonlyAuthoritySnapshot, withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";
import { withReadSnapshot } from "./read-snapshots.js";
import { stoppedLayoutRecordReader, type AuthoritySession } from "./session.js";
type ActivationResult = "prestate" | "committed";
type SettingsRepositories = Readonly<{
  commands: Pick<AuthorityRepositories["commands"], "insert">;
  commandAudits: Pick<AuthorityRepositories["commandAudits"], "insert">;
  configSnapshots: Pick<AuthorityRepositories["configSnapshots"], "insert">;
  runtimeConfig: Pick<AuthorityRepositories["runtimeConfig"], "activate" | "initialize">;
  settingsCurrent: Pick<AuthorityRepositories["settingsCurrent"], "advance">;
}>;
type ActivationTarget = Readonly<{
  resource: object;
  close: () => void;
  classify: (intent: FixedLayoutActivation, verifiedBackupPath: string) => ActivationResult;
  readApp: () => ReturnType<typeof fixedLayoutAppSettings>;
  withPublication: (work: (repositories: SettingsRepositories) => void) => void;
}>;
type ActivationConnection = Readonly<{
  admission: RuntimeAdmission;
  database: DatabaseSync;
  path: string;
  readSnapshot: <T>(work: () => T) => T;
  readCommand: (id: string) => z.output<typeof CommandRequestSchema> | undefined;
  readCommandAudit: (id: string) => z.output<typeof CommandAuditRecordSchema> | undefined;
}>;
function writeFixedLayoutActivation(intent: FixedLayoutActivation, readApp: ActivationTarget["readApp"], repositories: SettingsRepositories): void {
  const app = readApp();
  if (app === null) {
    if (intent.settingsInitialization === undefined || intent.priorActive !== null) throw new Error("fixed-layout-settings-missing");
    repositories.runtimeConfig.initialize(intent.snapshot, intent.settingsInitialization);
  } else {
    const update = intent.settingsUpdate === undefined ? undefined : fixedLayoutSettingsUpdate(intent, app.saved?.settings ?? app.initialization.settings.settings);
    if (update !== undefined) repositories.commands.insert(update.request);
    repositories.configSnapshots.insert(intent.snapshot);
    repositories.runtimeConfig.activate({ settingsRevision: intent.snapshot.revision, settingsFingerprint: update?.current.settingsFingerprint ?? intent.settingsFingerprint,
      configSnapshotId: intent.snapshot.configSnapshotId, configFingerprint: intent.snapshot.fingerprint, activatedAt: intent.snapshot.capturedAt });
    if (update !== undefined) {
      repositories.commandAudits.insert(update.audit);
      repositories.settingsCurrent.advance(update.current);
    }
  }
}
export function publishFixedLayoutActivation(admission: RuntimeAdmission, openTarget: (path: string, clock: Clock) => ActivationTarget) {
  const intent = admission.stopped.fixedLayoutActivation(), path = join(admission.stateRoot, "state.db");
  const clock = capturedInstantClock(intent.snapshot.capturedAt);
  admission.stopped.assertFixedLayoutDatabase(path);
  const layout = layoutWitness(admission);
  if (!layout) throw new Error("fixed-layout-admission-required");
  layout.files.check();
  const observed = inspectLayoutActivation(admission);
  layout.files.check();
  if (observed.state === "already-activated") return { state: "already-activated" as const, configSnapshotId: intent.snapshot.configSnapshotId };
  const database = openTarget(path, clock);
  let primary: { error: unknown } | undefined;
  try {
    const backupPath = join(admission.stateRoot, "backups", "authority", intent.backupFileName);
    if (database.classify(intent, backupPath) !== "prestate") throw new Error("fixed-layout-activation-baseline-changed");
    database.withPublication(repositories => {
      admission.stopped.assertFixedLayoutDatabase(path);
      writeFixedLayoutActivation(intent, database.readApp, repositories);
    });
    if (database.classify(intent, backupPath) !== "committed") throw new Error("fixed-layout-activation-unproved");
  } catch (error) { primary = { error }; }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database: database.resource, admission }); }
  if (primary !== undefined) throw primary.error;
  return { state: "activated" as const, configSnapshotId: intent.snapshot.configSnapshotId };
}
function baselineOutputPaths(baseline: DatabaseSync, intent: FixedLayoutActivation, baselineApp: ReturnType<typeof fixedLayoutAppSettings>,
  settings: ReturnType<typeof initialSettingsFileRecord>["settings"]): ReturnType<typeof fixedLayoutOutputPaths> {
  if (intent.priorActive !== null) {
    const priorSnapshotRow = baseline.prepare("SELECT payload_json FROM settings_snapshots WHERE id=?").get(intent.priorActive.configSnapshotId);
    const priorSnapshot = ConfigSnapshotRecordSchema.parse(JSON.parse(z.strictObject({ payload_json: z.string() }).parse(priorSnapshotRow).payload_json));
    if (priorSnapshot.fingerprint !== intent.priorActive.configFingerprint || priorSnapshot.config.paths.stateRoot !== intent.sourceRoot
      || priorSnapshot.config.paths.artifactRoot !== join(intent.sourceRoot, "artifacts")) throw new Error("fixed-layout-source-snapshot-mismatch");
    return fixedLayoutOutputPaths(settings, priorSnapshot.config.paths, intent.sourceRoot, dirname(intent.authorityPath));
  }
  if (baselineApp !== null || fixedLayoutSettingsSnapshots(baseline).length !== 0 || intent.settingsInitialization === undefined) throw new Error("fixed-layout-initialization-not-fresh");
  return {};
}
function assertFreshLayoutIds(baseline: DatabaseSync, intent: FixedLayoutActivation) {
  if (fixedLayoutSettingsSnapshots(baseline).some(row =>
    FixedLayoutSettingsSnapshotRowSchema.parse(JSON.parse(row)).id === intent.snapshot.configSnapshotId)) throw new Error("fixed-layout-snapshot-collision");
  const command = intent.settingsUpdate ?? intent.settingsInitialization;
  if (!command) return;
  const read = stoppedLayoutRecordReader(baseline);
  const reservations = createBulkReservationReads({ prepare: baseline.prepare.bind(baseline), savepointRollbacks: () => 0 });
  if (read("commands", command.commandId, CommandRequestSchema) !== undefined
    || read("command_audits", command.auditId, CommandAuditRecordSchema) !== undefined
    || reservations.parentsOf(command.commandId).length !== 0) throw new Error("fixed-layout-command-collision");
}
export function inspectMovingLayout(operation: OfflineMaintenanceOperation, store: ReturnType<typeof storeOwner>, input: FixedLayoutActivation) {
  const plan = FixedLayoutActivationSchema.parse(input);
  assertMovingLayoutOwner(operation, store, plan);
  const path = join(store.stateRoot, "profiles", plan.profileId, "state.db");
  return withReadonlyAuthoritySnapshot(path, database => {
    const pin = assertReadableStore(store, { database });
    if (!pin?.current || pin.upgrade || pin.current.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
      || pin.current.generation !== plan.preAuthorityGeneration) throw new Error("fixed-layout-entry-changed");
    if (inspectOpenDatabase(database, false).authorityContentFingerprint !== plan.preAuthorityContentFingerprint) throw new Error("fixed-layout-activation-baseline-changed");
    verifyBaselineSettings(database, plan);
    operation.assertHeld();
    return readMetaRow(database);
  }, 250, "reader");
}
function assertLayoutLogoutSource(intent: FixedLayoutActivation) {
  const { logout, preAuthorityContentFingerprint: fingerprint } = intent, settlement = logout?.settlement;
  if (settlement && (settlement.phase === "done" || settlement.before !== fingerprint)
    && settlement.after !== fingerprint) throw new Error("profile-logout-settlement-source-changed");
}
function verifyBaselineSettings(baseline: DatabaseSync, intent: FixedLayoutActivation) {
  assertLayoutLogoutSource(intent);
  assertFreshLayoutIds(baseline, intent);
  const baselineApp = fixedLayoutAppSettings(baseline), baselineSettings = baselineApp?.saved ?? initialSettingsFileRecord();
  if (baselineSettings.revision !== intent.settingsRevision || baselineSettings.settingsFingerprint !== intent.settingsFingerprint
    || canonicalJsonStringify(baselineApp?.active ?? null) !== canonicalJsonStringify(intent.priorActive)) throw new Error("fixed-layout-activation-settings-changed");
  const outputPaths = baselineOutputPaths(baseline, intent, baselineApp, baselineSettings.settings);
  if (canonicalJsonStringify(intent.settingsUpdate?.outputPaths ?? {}) !== canonicalJsonStringify(outputPaths)
    || baselineSettings.settings.paths?.browserProfileRoot !== intent.settingsUpdate?.previousBrowserRoot) throw new Error("fixed-layout-output-defaults-changed");
  const settings = intent.settingsUpdate ? fixedLayoutSettingsUpdate(intent, baselineSettings.settings).current.settings : baselineSettings.settings;
  assertLayoutSnapshot(intent, settings);
  return { baselineApp, baselineSettings };
}
function assertFixedLayoutSnapshots(database: DatabaseSync, baseline: DatabaseSync, intent: FixedLayoutActivation): void {
  const snapshots = fixedLayoutSettingsSnapshots(database), prior = fixedLayoutSettingsSnapshots(baseline);
  const expectedSnapshots = new Map<string, ConfigSnapshotRecord>([intent.snapshot].map(snapshot => [snapshot.configSnapshotId, snapshot]));
  const added = snapshots.filter(row => expectedSnapshots.has(FixedLayoutSettingsSnapshotRowSchema.parse(JSON.parse(row)).id));
  if (added.length !== expectedSnapshots.size || snapshots.length !== prior.length + expectedSnapshots.size
    || canonicalJsonStringify(snapshots.filter(row => !added.includes(row))) !== canonicalJsonStringify(prior)) throw new Error("fixed-layout-snapshot-history-changed");
  for (const row of added) {
    const parsed = FixedLayoutSettingsSnapshotRowSchema.parse(JSON.parse(row));
    if (canonicalJsonStringify(ConfigSnapshotRecordSchema.parse(JSON.parse(parsed.payload_json))) !== canonicalJsonStringify(expectedSnapshots.get(parsed.id))) throw new Error("fixed-layout-snapshot-mismatch");
  }
}
type CommittedLayout = ReturnType<typeof verifyBaselineSettings> & Readonly<{
  intent: FixedLayoutActivation;
  before: ReturnType<typeof readMetaRow>;
  after: ReturnType<typeof readMetaRow>;
}>;
type LayoutReader = Pick<ActivationConnection, "database" | "readCommand" | "readCommandAudit">;
function assertSettingsJournal(connection: LayoutReader, update: ReturnType<typeof fixedLayoutSettingsUpdate>): void {
  if (canonicalJsonStringify(connection.readCommand(update.request.commandId)) !== canonicalJsonStringify(update.request)
    || canonicalJsonStringify(connection.readCommandAudit(update.audit.auditId)) !== canonicalJsonStringify(update.audit)) throw new Error("fixed-layout-settings-journal-changed");
}

function expectedInitialization(intent: FixedLayoutActivation, baselineApp: ReturnType<typeof fixedLayoutAppSettings>) {
  return intent.settingsInitialization === undefined ? baselineApp?.initialization : {
    ...intent.settingsInitialization, configSnapshotId: intent.snapshot.configSnapshotId, configFingerprint: intent.snapshot.fingerprint,
    initializedAt: intent.snapshot.capturedAt, settings: initialSettingsFileRecord(),
  };
}

function expectedActivation(intent: FixedLayoutActivation, update: ReturnType<typeof fixedLayoutSettingsUpdate> | undefined) {
  return { generation: (intent.priorActive?.generation ?? 0) + 1, settingsRevision: intent.snapshot.revision,
    settingsFingerprint: update?.current.settingsFingerprint ?? intent.settingsFingerprint, configSnapshotId: intent.snapshot.configSnapshotId,
    configFingerprint: intent.snapshot.fingerprint, activatedAt: intent.snapshot.capturedAt };
}

function assertCommittedFixedLayout(connection: LayoutReader, layout: CommittedLayout): void {
  const { database } = connection;
  const { before, after, intent, baselineApp, baselineSettings } = layout;
  const app = fixedLayoutAppSettings(database);
  const update = intent.settingsUpdate === undefined ? undefined : fixedLayoutSettingsUpdate(intent, baselineSettings.settings);
  if (update !== undefined) assertSettingsJournal(connection, update);
  const expected = expectedActivation(intent, update);
  if (app === null || canonicalJsonStringify(app.saved) !== canonicalJsonStringify(update?.current ?? baselineApp?.saved ?? null)
    || canonicalJsonStringify(app.initialization) !== canonicalJsonStringify(expectedInitialization(intent, baselineApp))
    || canonicalJsonStringify(app.active) !== canonicalJsonStringify(expected)
    || after.authority_generation !== before.authority_generation + 1 || after.updated_at !== intent.snapshot.capturedAt) throw new Error("fixed-layout-activation-state-mismatch");
}

function classifyFixedLayoutActivation(connection: ActivationConnection, intent: FixedLayoutActivation, verifiedBackupPath: string,
  startup: boolean): ActivationResult {
  const { admission, path } = connection;
  if (startup) admission.checks.assertReadOnlyAuthorityDatabase(path); else admission.stopped.assertFixedLayoutDatabase(path);
  if (path !== intent.authorityPath || path !== join(admission.stateRoot, "state.db")
    || verifiedBackupPath !== join(admission.stateRoot, "backups", "authority", intent.backupFileName)) throw new Error("fixed-layout-activation-path-mismatch");
  return classifyBackup(connection, intent, verifiedBackupPath, startup);
}

function classifyBackup(connection: ActivationConnection, intent: FixedLayoutActivation, verifiedBackupPath: string, startup: boolean): ActivationResult {
  const { admission, database, readSnapshot } = connection;
  const copy = admission.copies.verifiedReadOnlyCopy(verifiedBackupPath, intent.backupSha256);
  return withVerifiedBackupCopy(copy, owner =>
    withAuthorityDatabaseReadOnly(owner, verifiedBackupPath, baseline => {
      inspectOpenDatabase(baseline, false);
      return readSnapshot(() => {
        if (!startup) assertReadableStore(storeOwner(admission, intent.profileId), { database });
        return compareLayoutImages(connection, baseline, intent);
      });
    }));
}

function compareLayoutImages(connection: LayoutReader, baseline: DatabaseSync, intent: FixedLayoutActivation): ActivationResult {
  const { database } = connection;
  const before = readMetaRow(baseline), after = readMetaRow(database);
  if (before.schema_version !== CURRENT_AUTHORITY_SCHEMA_VERSION || after.schema_version !== CURRENT_AUTHORITY_SCHEMA_VERSION
    || before.authority_generation !== intent.preAuthorityGeneration
    || authorityContentFingerprint(baseline) !== intent.preAuthorityContentFingerprint) throw new Error("fixed-layout-activation-baseline-changed");
  const settings = verifyBaselineSettings(baseline, intent);
  if (authorityContentFingerprint(database) === authorityContentFingerprint(baseline)) return "prestate";
  assertFixedLayoutPublications(baseline, database, before.authority_generation, intent.snapshot.capturedAt);
  if (fixedLayoutUnchangedAuthorityFingerprint(database, intent) !== fixedLayoutUnchangedAuthorityFingerprint(baseline, intent)) {
    throw new Error(`fixed-layout-unrelated-authority-changed: ${fixedLayoutChangedAuthorityTables(baseline, database).join(",")}`);
  }
  assertFixedLayoutSnapshots(database, baseline, intent);
  assertCommittedFixedLayout(connection, { ...settings, intent, before, after });
  return "committed";
}

export function inspectLayoutPrefix(backup: string, plan: FixedLayoutActivation, installationId: string) {
  return withReadonlyAuthoritySnapshot(plan.authorityPath, database =>
    withReadonlyAuthoritySnapshot(backup, baseline => {
      for (const image of [baseline, database]) {
        const owner = inspectOpenDatabase(image, false);
        if (owner.installationId !== installationId || owner.profileId !== plan.profileId) throw new Error("fixed-layout-installation-required");
      }
      return compareLayoutImages(layoutReader(database), baseline, plan);
    }, 250, "reader"), 250, "reader");
}

function layoutReader(database: DatabaseSync): LayoutReader {
  const read = stoppedLayoutRecordReader(database);
  return { database, readCommand: id => read("commands", id, CommandRequestSchema), readCommandAudit: id => read("command_audits", id, CommandAuditRecordSchema) };
}

export function inspectCommittedLayout(machine: RuntimeAdmission, plan: FixedLayoutActivation) {
  machine.checks.assertExclusive();
  machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
  const context = machine.readInstallationContext();
  const journal = context && readFixedLayoutIntent(context.workspace);
  if (!journal || journal.phase === "moving" || journal.installationId !== machine.locator.installationId
    || !journal.profiles.some(member => canonicalJsonStringify(member) === canonicalJsonStringify(plan))) throw new Error("fixed-layout-claim-changed");
  const root = join(machine.stateRoot, "profiles", plan.profileId);
  const path = join(root, "state.db");
  if (plan.authorityPath !== path || !machine.machine.readStartupProfileIds().includes(plan.profileId)) throw new Error("fixed-layout-activation-path-mismatch");
  machine.checks.assertStateRoot(path);
  const result = inspectLayoutSnapshot(machine, plan, true);
  if (result.state !== "committed") throw new Error("fixed-layout-activation-unproved");
  return result.fingerprint;
}

export function inspectLayoutActivation(admission: RuntimeAdmission) {
  const plan = admission.stopped.fixedLayoutActivation();
  admission.stopped.assertFixedLayoutDatabase(plan.authorityPath);
  const command = plan.settingsUpdate ?? plan.settingsInitialization;
  if (command && stoppedProfileOwnsCredentialCommand(admission, "layout", command.commandId)) throw new Error("fixed-layout-command-collision");
  const result = inspectLayoutSnapshot(admission, plan, false);
  admission.stopped.assertFixedLayoutDatabase(plan.authorityPath);
  return { state: result.state === "committed" ? "already-activated" : "prestate", configSnapshotId: plan.snapshot.configSnapshotId };
}

function inspectLayoutSnapshot(admission: RuntimeAdmission, plan: FixedLayoutActivation, committed: boolean) {
  const path = plan.authorityPath;
  return withReadonlyAuthoritySnapshot(path, database => {
    const inspection = inspectOpenDatabase(database, false);
    if (inspection.installationId !== admission.locator.installationId || inspection.profileId !== plan.profileId) throw new Error("fixed-layout-installation-required");
    const backup = join(dirname(path), "backups", "authority", plan.backupFileName);
    const state = classifyBackup({ admission, path, ...layoutReader(database), readSnapshot: work => work() }, plan, backup, committed);
    return { state, fingerprint: inspection.authorityContentFingerprint };
  }, 250, "reader");
}

export function classifySessionLayout(
  session: Pick<AuthoritySession, "assertOpen" | "admission" | "database" | "path" | "readSnapshotConnection" | "nativeRows">,
  intent: FixedLayoutActivation, verifiedBackupPath: string, startup = false,
): "prestate" | "committed" {
  session.assertOpen();
  return classifyFixedLayoutActivation({
    admission: session.admission, database: session.database, path: session.path, readSnapshot: work => withReadSnapshot(session.readSnapshotConnection, work),
    readCommand: id => session.nativeRows.readRecord("commands", id, CommandRequestSchema),
    readCommandAudit: id => session.nativeRows.readRecord("command_audits", id, CommandAuditRecordSchema),
  }, intent, verifiedBackupPath, startup);
}
