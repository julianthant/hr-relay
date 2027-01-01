import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SettingsFileRecord } from "../../../models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../models/config/snapshot.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { resolveConfigWithProvenance } from "../../app/config/resolve.js";
import { rebuildRuntimeIsolation, runtimeProfile } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { readAuthorityRestoreJournal } from "../admission/installation-recovery.js";
import { layoutProfileIds, recoverFixedLayoutPublication, withDefaultLayoutSource, type FixedLayoutPublication } from "../admission/installation.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../sqlite/migrations.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { file as layoutFile, hash as layoutHash } from "./existing-data-backup-files.js";
import {
  assertFixedLayoutSourceFence, createFixedLayoutDirectory, fixedLayoutEntries,
  FixedLayoutIntentSchema, FixedLayoutRefusedError, fixedLayoutOutputPaths, fixedLayoutUnfinished,
  readFixedLayoutIntent, type FixedLayoutActivation, type FixedLayoutIntent
} from "./fixed-layout.js";
import { prepareStoppedBackupClosure, type StoppedBackupClosure } from "./profile-inventory.js";
import { needsLayoutConversion, legacyLayout } from "./layout-conversion.js";
import { activateFixedLayoutProfiles, convertLayoutProfiles, preflightLayoutTarget } from "./startup-layout-activation.js";
import { startupStandingsFor, startupHolds, type StartupContext } from "./startup-standing.js";
import { repairBeforeStartupConversion, resumePendingAutomaticRestore } from "./startup-store-restore.js";

type PrepareStores = (context: StartupContext) => Promise<readonly string[]>;
type LayoutContext = StartupContext & { targetWorkspace: string };
type Manifest = Awaited<ReturnType<typeof import("./upgrade.js").backupStoppedAuthority>>["manifests"][number];

function assertEstablishedTarget(targetWorkspace: string, hasControl: boolean) {
  if (!hasControl || !existsSync(join(targetWorkspace, ".tracker", "control", "installation.json"))
    || !existsSync(join(targetWorkspace, ".tracker", "control", "locator.json"))
    || !existsSync(join(targetWorkspace, rebuildRuntimeIsolation.stateRoot))) throw new Error("fixed-layout-target-established-missing");
}

function assertSourceFence(sourceWorkspace: string, journal: ReturnType<typeof readFixedLayoutIntent>, hasControl: boolean, hasData: boolean) {
  if (hasControl || (hasData && journal?.sourceWorkspace !== sourceWorkspace)) throw new Error("fixed-layout-two-installations-present");
  if (hasData && journal !== undefined) assertFixedLayoutSourceFence(journal);
}

function needsMigration(sourceWorkspace: string, targetWorkspace: string, isolated: boolean, journal: ReturnType<typeof readFixedLayoutIntent>) {
  const targetControl = lstatSync(join(targetWorkspace, ".tracker", "control"), { throwIfNoEntry: false });
  const sourceControl = isolated ? undefined : lstatSync(join(sourceWorkspace, ".tracker", "control"), { throwIfNoEntry: false });
  const sourceData = isolated ? undefined : lstatSync(join(sourceWorkspace, rebuildRuntimeIsolation.stateRoot), { throwIfNoEntry: false });
  if (journal?.phase === "complete" || targetControl !== undefined) {
    assertEstablishedTarget(targetWorkspace, targetControl !== undefined);
    assertSourceFence(sourceWorkspace, journal, sourceControl !== undefined, sourceData !== undefined);
    return false;
  }
  if (lstatSync(join(targetWorkspace, rebuildRuntimeIsolation.stateRoot), { throwIfNoEntry: false }) !== undefined) throw new Error("fixed-layout-target-established-missing-control");
  if (sourceControl === undefined) {
    if (sourceData !== undefined) throw new Error("fixed-layout-source-established-missing-control");
    const tracker = join(targetWorkspace, ".tracker");
    if (lstatSync(tracker, { throwIfNoEntry: false }) !== undefined && readdirSync(tracker).length !== 0) throw new Error("fixed-layout-target-membership-unknown");
    createFixedLayoutDirectory(targetWorkspace);
    return false;
  }
  return true;
}

function activationSettings(saved: SettingsFileRecord, database: AuthorityDatabase, admission: RuntimeAdmission,
  { targetWorkspace, profileId }: { targetWorkspace: string; profileId: string }) {
  const priorActive = database.authority.runtimeConfig.get();
  const targetRoot = join(targetWorkspace, rebuildRuntimeIsolation.stateRoot, "profiles", profileId);
  const previousBrowserRoot = saved.settings.paths?.browserProfileRoot;
  if (previousBrowserRoot !== undefined && previousBrowserRoot !== join(admission.stateRoot, "browsers")) throw new Error("fixed-layout-custom-browser-root-unsupported");
  const priorSnapshot = priorActive === undefined ? undefined : database.authority.configSnapshots.get(priorActive.configSnapshotId);
  if (priorActive !== undefined && (priorSnapshot === undefined || priorSnapshot.fingerprint !== priorActive.configFingerprint)) throw new Error("fixed-layout-active-snapshot-required");
  const outputPaths = priorSnapshot === undefined ? {} : fixedLayoutOutputPaths(saved.settings, priorSnapshot.config.paths, admission.stateRoot, targetRoot);
  const settingsUpdate = previousBrowserRoot === undefined && Object.keys(outputPaths).length === 0 ? undefined
    : { commandId: randomUUID(), auditId: randomUUID(), ...(previousBrowserRoot === undefined ? {} : { previousBrowserRoot }), outputPaths };
  const settings = settingsUpdate === undefined ? saved.settings : { ...saved.settings, paths: { ...saved.settings.paths, ...outputPaths,
    ...(previousBrowserRoot === undefined ? {} : { browserProfileRoot: join(targetRoot, "browsers") }) } };
  return { priorActive, settings, settingsUpdate, targetRoot };
}

function profileActivation(context: LayoutContext, admission: RuntimeAdmission, database: AuthorityDatabase, source: { profileId: string; manifest: Manifest }): FixedLayoutActivation {
  const { profileId, manifest } = source;
  const { dependencies: { readBootSettings }, targetWorkspace, hostFacts, clock } = context;
  const saved = readBootSettings(database.authority);
  const { priorActive, settings, settingsUpdate, targetRoot } = activationSettings(saved, database, admission, { targetWorkspace, profileId });
  const resolved = resolveConfigWithProvenance(settings, hostFacts, clock, { stateRoot: targetRoot, artifactRoot: join(targetRoot, "artifacts") });
  const snapshot = ConfigSnapshotRecordSchema.parse({ configSnapshotId: randomUUID(), revision: saved.revision + (settingsUpdate === undefined ? 0 : 1),
    config: resolved.config, preferences: resolved.preferences, preferencesFingerprint: resolved.preferencesFingerprint,
    provenance: resolved.provenance, fingerprint: resolved.fingerprint,
    capturedAt: clock.now().toISOString(), capturedBy: LOCAL_OPERATOR_ACTOR_ID });
  return { profileId, sourceRoot: admission.stateRoot, authorityPath: join(targetRoot, "state.db"), backupFileName: manifest.backupFileName,
    backupSha256: manifest.sha256, backupManifestSha256: layoutHash(layoutFile(join(admission.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`), "managed data").bytes),
    preAuthorityGeneration: manifest.authorityGeneration, preAuthorityContentFingerprint: manifest.authorityContentFingerprint,
    settingsRevision: saved.revision, settingsFingerprint: saved.settingsFingerprint, priorActive: priorActive ?? null,
    ...(priorActive === undefined ? { settingsInitialization: { commandId: randomUUID(), auditId: randomUUID() } } : {}),
    ...(admission.upgrade.stoppedUpgradeLogout() === undefined ? {} : { logout: admission.upgrade.stoppedUpgradeLogout() }),
    ...(settingsUpdate === undefined ? {} : { settingsUpdate }),
    snapshot };
}

async function preparePublication(context: LayoutContext, machine: RuntimeAdmission, owned: RuntimeAdmission[]) {
  const { dependencies: { profileBrowserClosure, openFixedLayoutSource }, workspace: sourceWorkspace, targetWorkspace, clock, hostFacts } = context;
  const sources: Array<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }> = [], profiles: FixedLayoutActivation[] = [];
  const operation = machine.machine.maintenanceOperation();
  for (const profileId of machine.machine.readStartupProfileIds()) {
    const admission = await machine.upgrade.forStoppedProfileLayout({ browserClosure: profileBrowserClosure, profileId, restore: operation, clock, hostFacts });
    owned.push(admission);
    const processLockRoot = join(sourceWorkspace, rebuildRuntimeIsolation.processLockRoot);
    const closure = await prepareStoppedBackupClosure(profileBrowserClosure, admission, operation, { clock, processLockRoot });
    sources.push({ admission, closure });
    const { backupStoppedAuthority } = await import("./upgrade.js");
    const backup = await backupStoppedAuthority(closure, admission, { stateRoot: admission.stateRoot, clock, processLockRoot, restore: operation, trigger: "schema-migration" });
    const manifest = backup.manifests[0];
    if (backup.manifests.length !== 1 || manifest === undefined || manifest.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("fixed-layout-current-backup-required");
    const database = openFixedLayoutSource(machine, admission, clock);
    let primary: { error: unknown } | undefined;
    try {
      profiles.push(profileActivation(context, admission, database, { profileId, manifest }));
    } catch (error) { primary = { error }; }
    try { database.close(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database, admission }); }
    if (primary !== undefined) throw primary.error;
  }
  return machine.machine.prepareFixedLayoutPublication(FixedLayoutIntentSchema.parse({ schemaVersion: 1, operationId: operation.operationId,
    installationId: machine.locator.installationId, sourceWorkspace, targetWorkspace, phase: "moving",
    data: fixedLayoutEntries(machine.stateRoot), control: fixedLayoutEntries(join(sourceWorkspace, ".tracker", "control")),
    bindings: machine.machine.fixedLayoutBindings(targetWorkspace), profiles }), sources);
}

async function migrateSource(context: LayoutContext, prepareStores: PrepareStores) {
  const { dependencies, workspace: sourceWorkspace, lifetime, hostFacts, clock } = context;
  const { withStoppedMachineStorage, profileBrowserClosure, upgradeStoppedControl } = dependencies;
  assertMaintenanceCustodyAvailable("layout-migration");
  return withDefaultLayoutSource(sourceWorkspace, lifetime, async () => {
    await resumePendingAutomaticRestore(dependencies, sourceWorkspace, lifetime);
    await withStoppedMachineStorage(sourceWorkspace, lifetime, async convert => {
      if (convert.machine.requiresFlatStoreMigration()) await convert.stopped.startCleanFlatStore(profileBrowserClosure);
    }, repairBeforeStartupConversion(context));
    await withStoppedMachineStorage(sourceWorkspace, lifetime, control => upgradeStoppedControl(control, hostFacts, clock));
    await prepareStores(context);
    const [held] = startupHolds(startupStandingsFor(lifetime));
    if (held !== undefined) throw held.cause instanceof Error ? held.cause : new FixedLayoutRefusedError(held.cause);
    return withStoppedMachineStorage(sourceWorkspace, lifetime, (machine, owned) => preparePublication(context, machine, owned));
  });
}

function inspectLayoutCompletion(intent: FixedLayoutIntent) {
  const restore = readAuthorityRestoreJournal(intent.targetWorkspace, "stopped");
  return needsLayoutConversion(intent, {
    members: () => restore?.invalidation?.priorDocument.profiles.map(row => row.profileId) ?? layoutProfileIds(intent, "later"),
    lockOwners: () => layoutProfileIds(intent, "lock-owners", restore?.source),
    restore,
  });
}

async function resumeLayoutTarget(context: StartupContext, intent: FixedLayoutIntent) {
  const { lifetime, dependencies: { withStoppedMachineStorage } } = context;
  const target = intent.targetWorkspace;
  lifetime.assertExclusiveWorkspaceTarget(target);
  try {
    if (intent.phase === "complete" && !inspectLayoutCompletion(intent)) return;
    const recheck = await preflightLayoutTarget(intent);
    lifetime.assertExclusiveWorkspaceTarget(target);
    recheck();
    await withStoppedMachineStorage(target, lifetime, machine => {
      recheck();
      return intent.phase === "complete" ? convertLayoutProfiles(machine, intent) : activateFixedLayoutProfiles(machine);
    });
  } catch (error) {
    lifetime.retainSourceClosure(error);
    throw error;
  }
}

function checkedLayoutJournal(sourceWorkspace: string, targetWorkspace: string) {
  const journal = readFixedLayoutIntent(targetWorkspace);
  const isolated = runtimeProfile !== "production";
  if (isolated && journal !== undefined) throw new Error("runtime-profile-foreign-layout-journal");
  const unfinished = fixedLayoutUnfinished(journal?.phase ?? "absent");
  if (unfinished && journal?.sourceWorkspace !== sourceWorkspace) throw new Error("fixed-layout-recovery-source-foreign");
  return { journal, isolated, unfinished };
}

export async function prepareLayout(context: StartupContext, targetWorkspace: string, prepareStores: PrepareStores): Promise<void> {
  const { workspace: sourceWorkspace, lifetime } = context;
  if (sourceWorkspace === targetWorkspace) throw new Error("fixed-layout-source-target-equal");
  lifetime.assertHeld();
  const { journal, isolated, unfinished } = checkedLayoutJournal(sourceWorkspace, targetWorkspace);
  let publication: FixedLayoutPublication | undefined;
  if (unfinished) {
    assertMaintenanceCustodyAvailable("layout-migration");
    publication = recoverFixedLayoutPublication(targetWorkspace, lifetime);
  }
  else {
    if (!needsMigration(sourceWorkspace, targetWorkspace, isolated, journal)) {
      if (journal?.phase === "complete" && legacyLayout(journal)) {
        await resumeLayoutTarget(context, journal);
      }
      return;
    }
    publication = await migrateSource({ ...context, targetWorkspace }, prepareStores);
  }
  if (publication === undefined) throw new Error("fixed-layout-publication-required");
  await lifetime.transferFixedLayout(publication);
  const current = readFixedLayoutIntent(targetWorkspace);
  if (current?.phase !== "configuring" || current.operationId !== publication.operationId) throw new Error("fixed-layout-publication-missing");
  await resumeLayoutTarget(context, current);
}
