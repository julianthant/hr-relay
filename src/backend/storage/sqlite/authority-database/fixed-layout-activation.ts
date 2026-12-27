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
import { fixedLayoutOutputPaths, fixedLayoutSettingsUpdate, type FixedLayoutActivation } from "../../maintenance/fixed-layout.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import { readMetaRow } from "../authority-connection.js";
import { authorityContentFingerprint, inspectOpenDatabase } from "../authority-inspection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { assertFixedLayoutPublications, fixedLayoutAppSettings, fixedLayoutChangedAuthorityTables, fixedLayoutSettingsSnapshots, fixedLayoutUnchangedAuthorityFingerprint, FixedLayoutSettingsSnapshotRowSchema } from "../authority-upgrades.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";
import { withReadSnapshot } from "./read-snapshots.js";
import type { AuthoritySession } from "./session.js";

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

export function publishFixedLayoutActivation(admission: RuntimeAdmission, openTarget: (path: string, clock: Clock) => ActivationTarget, inspect: boolean) {
  const intent = admission.stopped.fixedLayoutActivation(), path = join(admission.stateRoot, "state.db");
  const clock = capturedInstantClock(intent.snapshot.capturedAt);
  admission.stopped.assertFixedLayoutDatabase(path);
  const database = openTarget(path, clock);
  let primary: { error: unknown } | undefined;
  let result: Readonly<{ state: "activated" | "already-activated" | "prestate"; configSnapshotId: string }> | undefined;
  try {
    const backupPath = join(admission.stateRoot, "backups", "authority", intent.backupFileName);
    const prior = database.classify(intent, backupPath);
    if (!inspect && prior === "prestate") {
      database.withPublication(repositories => {
        admission.stopped.assertFixedLayoutDatabase(path);
        writeFixedLayoutActivation(intent, database.readApp, repositories);
      });
    }
    if (!inspect && database.classify(intent, backupPath) !== "committed") throw new Error("fixed-layout-activation-unproved");
    result = { state: prior === "committed" ? "already-activated" : inspect ? "prestate" : "activated", configSnapshotId: intent.snapshot.configSnapshotId };
  } catch (error) { primary = { error }; }
  try { database.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database: database.resource, admission }); }
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("fixed-layout-activation-result-missing");
  return result;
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

function verifyBaselineSettings(baseline: DatabaseSync, intent: FixedLayoutActivation) {
  const baselineApp = fixedLayoutAppSettings(baseline), baselineSettings = baselineApp?.saved ?? initialSettingsFileRecord();
  if (baselineSettings.revision !== intent.settingsRevision || baselineSettings.settingsFingerprint !== intent.settingsFingerprint
    || canonicalJsonStringify(baselineApp?.active ?? null) !== canonicalJsonStringify(intent.priorActive)) throw new Error("fixed-layout-activation-settings-changed");
  const outputPaths = baselineOutputPaths(baseline, intent, baselineApp, baselineSettings.settings);
  if (canonicalJsonStringify(intent.settingsUpdate?.outputPaths ?? {}) !== canonicalJsonStringify(outputPaths)
    || baselineSettings.settings.paths?.browserProfileRoot !== intent.settingsUpdate?.previousBrowserRoot) throw new Error("fixed-layout-output-defaults-changed");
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

function assertSettingsJournal(connection: ActivationConnection, update: ReturnType<typeof fixedLayoutSettingsUpdate>): void {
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

function assertCommittedFixedLayout(connection: ActivationConnection, layout: CommittedLayout): void {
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
  const { admission, path, database, readSnapshot } = connection;
  if (startup) admission.checks.assertReadOnlyAuthorityDatabase(path); else admission.stopped.assertFixedLayoutDatabase(path);
  if (path !== intent.authorityPath || path !== join(admission.stateRoot, "state.db")
    || verifiedBackupPath !== join(admission.stateRoot, "backups", "authority", intent.backupFileName)) throw new Error("fixed-layout-activation-path-mismatch");
  const copy = admission.copies.verifiedReadOnlyCopy(verifiedBackupPath, intent.backupSha256);
  let retain = false;
  try {
    return withAuthorityDatabaseReadOnly(copy, verifiedBackupPath, baseline => {
      inspectOpenDatabase(baseline, false);
      return readSnapshot(() => {
        const before = readMetaRow(baseline), after = readMetaRow(database);
        if (before.schema_version !== CURRENT_AUTHORITY_SCHEMA_VERSION || after.schema_version !== CURRENT_AUTHORITY_SCHEMA_VERSION
          || before.authority_generation !== intent.preAuthorityGeneration
          || authorityContentFingerprint(baseline) !== intent.preAuthorityContentFingerprint) throw new Error("fixed-layout-activation-baseline-changed");
        if (!startup) assertReadableStore(storeOwner(admission, intent.profileId), { database });
        const settings = verifyBaselineSettings(baseline, intent);
        if (authorityContentFingerprint(database) === authorityContentFingerprint(baseline)) return "prestate";
        assertFixedLayoutPublications(baseline, database, before.authority_generation, intent.snapshot.capturedAt);
        if (fixedLayoutUnchangedAuthorityFingerprint(database, intent) !== fixedLayoutUnchangedAuthorityFingerprint(baseline, intent)) {
          throw new Error(`fixed-layout-unrelated-authority-changed: ${fixedLayoutChangedAuthorityTables(baseline, database).join(",")}`);
        }
        assertFixedLayoutSnapshots(database, baseline, intent);
        assertCommittedFixedLayout(connection, { ...settings, intent, before, after });
        return "committed";
      });
    });
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    if (retain) throw retainAuthoritySourceClosure([error], { admission: copy });
    throw error;
  } finally { if (!retain) copy.release(); }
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
