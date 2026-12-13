import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { existsSync } from "node:fs";
import { dirname,join,resolve } from "node:path";
import { z } from "zod";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../admission/process-root.js";
import { pendingDiagnosticArtifacts } from "../artifacts/content-addressed-artifact-writer.js";
import type { BrowserProfileProbeFactory } from "../browser-roots.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { inspectAuthorityBackupReadOnly,openAuthorityBackupSourceReadOnly } from "../sqlite/backup-inspection.js";
import { LOG_DATABASE_NAMES } from "../events/log-mutations.js";
import { AuthorityBackupService,backupLogPaths,reconcileBackupsAfterBrowserClosure,verifyBackupManifestAtPath,verifyStoppedBackupManifestAtPath,type VerifiedBackup } from "../sqlite/backup-service.js";
import { BASELINE_FROM_AUTHORITY_SCHEMA_VERSIONS, isUpgradeableAuthoritySchemaVersion, RUN_PAUSE_ORIGIN_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { BUILD_ID_ENVELOPE_SCHEMA_VERSION,CURRENT_AUTHORITY_SCHEMA_VERSION,deriveAuthorityUpgradePlanDigest,WORKER_CUSTODY_SCHEMA_VERSION } from "../sqlite/migrations.js";
import { requireDatabaseSourcePath } from "../sqlite/recovery-admission.js";
import { assertStoppedBackupClosure,prepareStoppedBackupClosure,readStoppedProfileUpgradeInventory,StorageBackupClosureUnprovedError,type ProfileBrowserClosure,type StoppedBackupClosure } from "./profile-inventory.js";
export const StorageUpgradeReportSchema = z.strictObject({
  state: z.enum(["planned", "initialized", "upgraded", "already-upgraded"]),
  fromSchemaVersion: z.literal(BASELINE_FROM_AUTHORITY_SCHEMA_VERSIONS),
  toSchemaVersion: z.literal(CURRENT_AUTHORITY_SCHEMA_VERSION),
  credentials: z.literal("unchanged"),
  compaction: z.literal("failed").optional(),
  diagnostics: z.strictObject({ reclaimedStages: z.number().int().nonnegative(), retainedStages: z.number().int().nonnegative(), capacityWarning: z.boolean() }).optional(),
});
export type StorageUpgradeReport = z.infer<typeof StorageUpgradeReportSchema>;
const failedCompaction = (outcome: ReturnType<typeof AuthorityDatabase.stopped.compactStopped>) => outcome === "failed" ? outcome : undefined;
export interface StorageUpgradeInput {
  readonly stateRoot: string;
  readonly processLockRoot: string;
  readonly plan: boolean;
}
function requireStopped(admission:RuntimeAdmission,input:StorageUpgradeInput,_clock:Clock,backup=false):void {
  if (backup) admission.upgrade.assertStoppedAuthorityBackup(join(input.stateRoot,"state.db"),input.processLockRoot);
  else admission.upgrade.assertStoppedProfileUpgrade(join(input.stateRoot,"state.db"),input.processLockRoot);
  const operation = admission.machine.maintenanceOperation();
  admission.machine.assertOfflineMaintenance(operation);
  assertOfflineMaintenanceForProcessRoot(operation, input.processLockRoot);
}
export async function backupStoppedAuthority(closure: StoppedBackupClosure, admission:RuntimeAdmission,stateRoot:string,clock:Clock,processLockRoot:string,restore:OfflineMaintenanceOperation, trigger: "schema-migration" | "graceful-drain") {
  const stopped = requireRuntimeAdmission(admission).stopped.forStoppedMaintenance(restore);
  const input={stateRoot,processLockRoot,plan:false};
  const verifyHeld=()=>{ admission.machine.assertOfflineMaintenance(restore); assertOfflineMaintenanceForProcessRoot(restore,processLockRoot); assertStoppedBackupClosure(closure,admission,restore); };
  let operationFailure: { error: unknown } | undefined;
  let result: Awaited<ReturnType<AuthorityBackupService["request"]>> | undefined;
  try {
    stopped.upgrade.assertStoppedAuthorityBackup(join(stateRoot,"state.db"),processLockRoot);stopped.checks.assertStateRoot(stateRoot);
    verifyHeld();
    requireStopped(stopped,input,clock,true);
    assertMaintenanceCustodyAvailable("backup");
    const schemaVersion=AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission: stopped,path: join(stateRoot,"state.db"),processLockRoot,clock }).schemaVersion;
    const source=openAuthorityBackupSourceReadOnly(stopped,join(stateRoot,"state.db"),250,schemaVersion);
    let report: Awaited<ReturnType<AuthorityBackupService["request"]>> | undefined;
    let primary: { error: unknown } | undefined;
    try {report=await new AuthorityBackupService(stopped,source,{directory:join(stateRoot,"backups","authority"), ...(trigger === "graceful-drain" ? { purpose: "clean-shutdown" } : {})},clock)
      .request({trigger,requiredGeneration:source.getMeta().authorityGeneration});
    }catch(error){primary={error};}
    const failures: unknown[] = [];
    try{source.close();}catch(error){failures.push(error);}
    if(failures.length===0)try{verifyHeld();requireStopped(stopped,input,clock,true);}catch(error){failures.push(error);}
    if(failures.length!==0){
      const errors=primary===undefined?failures:[primary.error,...failures];
      if(errors.some(error=>hasUnprovedSourceClosure(error)))throw retainAuthoritySourceClosure(errors,{backupSource:source,admission,restore});
      if(errors.length===1)throw errors[0];
      throw new AggregateError(errors,"authority-backup-source-close-failed",{cause:errors[0]});
    }
    if(primary!==undefined)throw primary.error;
    if(report===undefined)throw new Error("upgrade-backup-result-unavailable");
    result=report;
  }catch(error){operationFailure={error};}
  if(operationFailure !== undefined && hasUnprovedSourceClosure(operationFailure.error))throw retainAuthoritySourceClosure([operationFailure.error],{restore,admission:stopped});
  if (stopped !== admission) stopped.release();
  if(operationFailure!==undefined)throw operationFailure.error;
  if(result===undefined)throw new Error("authority-backup-result-missing");
  return result;
}

export async function upgradeStorage(browserClosure: ProfileBrowserClosure, admission:RuntimeAdmission,input:StorageUpgradeInput,clock:Clock,
  restore:OfflineMaintenanceOperation):Promise<StorageUpgradeReport> {
  const sourceAdmission = admission;
  admission.machine.assertOfflineMaintenance(restore); restore.consume();
  const path=join(input.stateRoot,"state.db");
  let inspection: ReturnType<typeof AuthorityDatabase.stopped.inspectStoppedUpgrade> | undefined;
  let result: StorageUpgradeReport | undefined;
  let primary: { error: unknown } | undefined;
  try {
  admission = admission.stopped.forStoppedMaintenance(restore);
  requireRuntimeAdmission(admission).checks.assertStateRoot(input.stateRoot);
  admission.checks.assertReadOnlyAuthorityDatabase(path);requireDatabaseSourcePath(path);
  requireStopped(admission,input,clock);
  inspection=existsSync(path)?AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission,path,processLockRoot: input.processLockRoot,clock }):undefined;
  result = await (async () => {
  const report=(state:StorageUpgradeReport["state"],compaction?:StorageUpgradeReport["compaction"])=>StorageUpgradeReportSchema.parse({state,
    fromSchemaVersion:inspection?.schemaVersion??0,toSchemaVersion:CURRENT_AUTHORITY_SCHEMA_VERSION,credentials:"unchanged",...(compaction===undefined?{}:{compaction})});
  if(input.plan)return report("planned");
  admission.machine.assertOfflineMaintenance(restore);
    requireStopped(admission,input,clock);
    if(inspection!==undefined){
      if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) assertMaintenanceCustodyAvailable("schema-upgrade");
      const again=AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission,path,processLockRoot: input.processLockRoot,clock });
      if(again.authorityGeneration!==inspection.authorityGeneration||again.authorityContentFingerprint!==inspection.authorityContentFingerprint)throw new Error("source-changed: re-plan upgrade");
      if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) {
        const closure = await prepareStoppedBackupClosure(browserClosure, admission, restore, clock, input.processLockRoot);
        const backupReport=await backupStoppedAuthority(closure, admission,input.stateRoot,clock,input.processLockRoot,restore,"schema-migration");
        const manifest=backupReport.manifests.at(-1);
        if(manifest===undefined)throw new Error("upgrade-verified-backup-required");
        const backup=verifyStoppedBackupManifestAtPath(admission,join(input.stateRoot,"backups","authority",`${manifest.backupFileName}.manifest.json`));
        AuthorityDatabase.stopped.upgradeStopped({ admission,path,processLockRoot: input.processLockRoot,clock,
          expectedFingerprint: inspection.authorityContentFingerprint,backup,verifyBackup: verifyStoppedBackupManifestAtPath });
        requireStopped(admission,input,clock);
        const upgraded=inspectAuthorityBackupReadOnly(admission,path);
        return report("upgraded",failedCompaction(AuthorityDatabase.stopped.compactStopped({ admission,path,processLockRoot: input.processLockRoot,clock,expected: upgraded })));
      }
      const pending = pendingDiagnosticArtifacts(admission);
      if (pending.length === 0) return report("already-upgraded");
      assertMaintenanceCustodyAvailable("schema-upgrade");
      const reclaimedStages = AuthorityDatabase.stopped.reclaimStoppedDiagnostics({ admission, path, processLockRoot: input.processLockRoot, clock, operation: restore });
      requireStopped(admission,input,clock);
      const final = inspectAuthorityBackupReadOnly(admission,path);
      if (final.authorityGeneration !== inspection.authorityGeneration || final.authorityContentFingerprint !== inspection.authorityContentFingerprint) throw new Error("source-changed: diagnostic maintenance authority changed");
      const retainedStages = pendingDiagnosticArtifacts(admission).length;
      return StorageUpgradeReportSchema.parse({ ...report("already-upgraded"), diagnostics: {
        reclaimedStages, retainedStages, capacityWarning: retainedStages > 0,
      } });}
    if(existsSync(path))throw new Error("source-changed: re-plan upgrade");
    AuthorityDatabase.stopped.initializeProfile(admission, clock);
    return report("initialized");
  })();
  } catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], {
    admission, restore,
  });
  const failures: unknown[] = [];
  try { if (admission !== sourceAdmission) admission.release(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) throw retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], {
    admission, restore,
  });
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error('storage-upgrade-result-unavailable');
  return result;
}

type ReadyUpgradeInventory = ReturnType<typeof readStoppedProfileUpgradeInventory>;

function assertReadyUpgradeInventory(before: ReadyUpgradeInventory, after: ReadyUpgradeInventory, path: string,
  publication: Readonly<{ kind: "unchanged" }> | Readonly<{ kind: "upgraded"; sourceFingerprint: string; sourceSchemaVersion: number }>, backup?: VerifiedBackup): void {
  if (before.operationId !== after.operationId) throw new Error("profile-stopped-upgrade-operation-changed");
  const { upgrades: priorUpgrades, ...priorFacts } = before.facts;
  const { upgrades: nextUpgrades, ...nextFacts } = after.facts;
  const runsDeleted = publication.kind === "upgraded" && publication.sourceSchemaVersion < BUILD_ID_ENVELOPE_SCHEMA_VERSION;
  if (runsDeleted && nextFacts.runs.length !== 0) throw new Error("profile-stopped-upgrade-resources-changed");
  const custodyConverted = publication.kind === "upgraded" && publication.sourceSchemaVersion < WORKER_CUSTODY_SCHEMA_VERSION;
  const kept = new Set(nextFacts.runs.map(run => run.envelope.runId));
  const comparable = (facts: typeof priorFacts) => runsDeleted ? { ...facts, runs: [] }
    : custodyConverted ? { ...facts, runs: facts.runs.filter(run => kept.has(run.envelope.runId)) } : facts;
  const prior = comparable(priorFacts);
  const expected = publication.kind === "upgraded" && publication.sourceSchemaVersion < RUN_PAUSE_ORIGIN_SCHEMA_VERSION
    ? { ...prior, runs: prior.runs.map(run => run.pause === undefined ? run : { ...run, pause: { ...run.pause, origin: "operator" } }) } : prior;
  if (canonicalJsonStringify(expected) !== canonicalJsonStringify(comparable(nextFacts))) throw new Error("profile-stopped-upgrade-resources-changed");
  if (publication.kind === "unchanged") {
    if (canonicalJsonStringify(priorUpgrades) !== canonicalJsonStringify(nextUpgrades)) throw new Error("profile-stopped-upgrade-journal-changed");
  } else {
    const added = nextUpgrades.at(-1);
    if (backup === undefined || nextUpgrades.length !== priorUpgrades.length + 1
      || canonicalJsonStringify(nextUpgrades.slice(0, -1)) !== canonicalJsonStringify(priorUpgrades)
      || added?.phase !== "settled" || added.fromSchemaVersion !== publication.sourceSchemaVersion || added.toSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
      || added.upgradeId !== publication.sourceFingerprint || added.planDigest !== deriveAuthorityUpgradePlanDigest(publication.sourceSchemaVersion, publication.sourceFingerprint)
      || added.backup.manifestPath !== backup.manifestPath || added.backup.sha256 !== backup.manifest.sha256
      || added.backup.authorityGeneration !== backup.manifest.authorityGeneration) throw new Error("profile-stopped-upgrade-publication-unproved");
  }
  const sourcePaths = new Set([path, `${path}-wal`, `${path}-shm`]);
  const logPaths = publication.kind === "upgraded"
    ? LOG_DATABASE_NAMES.flatMap(name => ["", "-wal", "-shm"].map(suffix => join(dirname(path), `${name}.db${suffix}`))) : [];
  const allowed = new Set([...logPaths, ...(backup === undefined ? [] : [backup.backupPath, backup.manifestPath, ...backupLogPaths(backup.backupPath),
    join(dirname(path), "backups"), join(dirname(path), "backups", "authority")])]);
  const publishedDirectories = new Set([dirname(path), join(dirname(path), "backups"), join(dirname(path), "backups", "authority")]);
  const directoryIdentity = (entry: ReadyUpgradeInventory["membership"]["identities"][number]) => ({ path: entry.path, device: entry.device, inode: entry.inode, mode: entry.mode });
  for (const entry of before.membership.identities) {
    if (publication.kind === "upgraded" && (sourcePaths.has(entry.path) || logPaths.includes(entry.path))) continue;
    const current = after.membership.identities.find(value => value.path === entry.path);
    if (current === undefined || canonicalJsonStringify(entry.directory && publishedDirectories.has(entry.path) ? directoryIdentity(entry) : entry)
      !== canonicalJsonStringify(current.directory && publishedDirectories.has(current.path) ? directoryIdentity(current) : current)) throw new Error("profile-stopped-upgrade-copy-changed");
  }
  if (after.membership.identities.some(entry => !before.membership.identities.some(prior => prior.path === entry.path)
    && !allowed.has(entry.path) && !(publication.kind === "upgraded" && sourcePaths.has(entry.path)))) throw new Error("profile-stopped-upgrade-copy-membership-changed");
}

export async function upgradeReadyProfileStorage(browserClosure: ProfileBrowserClosure, machine: RuntimeAdmission, claim: string,
  input: Readonly<{ plan: boolean; hostFacts: HostConfigFacts }>, clock: Clock): Promise<StorageUpgradeReport> {
  return AuthorityDatabase.stopped.withUpgradeInspections(() => upgradeRegisteredProfile(browserClosure, machine, claim, input, clock, "manual"));
}

type UpgradeStage = "admission" | "backup-closure" | "backup" | "migration" | "readback";

export async function upgradeProfileAtStartup(browserClosure: ProfileBrowserClosure, machine: RuntimeAdmission, claim: string,
  hostFacts: HostConfigFacts, clock: Clock, onStage?: (stage: UpgradeStage) => void): Promise<StorageUpgradeReport> {
  return AuthorityDatabase.stopped.withUpgradeInspections(() => upgradeRegisteredProfile(browserClosure, machine, claim, { plan: false, hostFacts }, clock, "startup", onStage));
}

async function upgradeRegisteredProfile(browserClosure: ProfileBrowserClosure, machine: RuntimeAdmission, claim: string,
  input: Readonly<{ plan: boolean; hostFacts: HostConfigFacts }>, clock: Clock, purpose: "manual" | "startup", onStage?: (stage: UpgradeStage) => void): Promise<StorageUpgradeReport> {
  requireRuntimeAdmission(machine).checks.assertExclusive();
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("profile-stopped-upgrade-installation-required");
  const processLockRoot = resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot);
  machine.machine.assertFixedProcessLockRoot(context.workspace, processLockRoot);
  const restore = machine.machine.acquireOfflineMaintenance();
  restore.consume();
  let admission: RuntimeAdmission | undefined;
  let result: StorageUpgradeReport | undefined;
  let primary: { error: unknown } | undefined;
  try {
    onStage?.("admission");
    const admissionClosure = input.plan ? browserClosure : reconcileBackupsAfterBrowserClosure(browserClosure, machine, restore);
    admission = await (purpose === "startup" ? machine.upgrade.forStartupProfileUpgrade({ browserClosure: admissionClosure, profileId: claim, restore, clock, hostFacts: input.hostFacts })
      : machine.upgrade.forStoppedProfileUpgrade({ browserClosure: admissionClosure, profileId: claim, restore, clock, hostFacts: input.hostFacts }));
    result = await runReadyProfileUpgrade(browserClosure, machine, admission, processLockRoot, restore, input, clock, onStage);
  } catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], { ...(admission === undefined ? {} : { admission }), restore });
  const failures: unknown[] = [];
  try { admission?.release(); } catch (error) { failures.push(error); }
  try { restore.release(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) throw retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], { ...(admission === undefined ? {} : { admission }), restore });
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("profile-stopped-upgrade-result-unavailable");
  return result;
}

async function runReadyProfileUpgrade(browserClosure: ProfileBrowserClosure, machine: RuntimeAdmission, owner: RuntimeAdmission, processLockRoot: string,
  restore: OfflineMaintenanceOperation, input: Readonly<{ plan: boolean; hostFacts: HostConfigFacts }>, clock: Clock, onStage?: (stage: UpgradeStage) => void): Promise<StorageUpgradeReport> {
  const path = join(owner.stateRoot, "state.db");
  const inspect = () => AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission: owner, path, processLockRoot, clock });
  const inspectInventory = () => readStoppedProfileUpgradeInventory({ machine, admission: owner, hostFacts: input.hostFacts, clock, browserClosure });
  const initial = inspect();
  let closure: StoppedBackupClosure | undefined;
  if (!input.plan && isUpgradeableAuthoritySchemaVersion(initial.schemaVersion)) {
    onStage?.("backup-closure");
    closure = await prepareStoppedBackupClosure(browserClosure, owner, restore, clock, processLockRoot);
  }
  let inventory = inspectInventory();
  const revalidate = (backup?: VerifiedBackup) => {
    owner.upgrade.assertReadyStoppedProfileUpgradeOwner(machine);
    const current = inspect();
    if (current.schemaVersion !== initial.schemaVersion || current.authorityGeneration !== initial.authorityGeneration
      || current.authorityContentFingerprint !== initial.authorityContentFingerprint) throw new Error("source-changed: re-plan upgrade");
    const currentInventory = inspectInventory();
    assertReadyUpgradeInventory(inventory, currentInventory, path, { kind: "unchanged" }, backup);
    return currentInventory;
  };
  revalidate();
  const report = (state: StorageUpgradeReport["state"], compaction?: StorageUpgradeReport["compaction"]) => StorageUpgradeReportSchema.parse({ state,
    fromSchemaVersion: initial.schemaVersion, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged", ...(compaction === undefined ? {} : { compaction }) });
  if (input.plan) return report("planned");
  if (initial.schemaVersion === CURRENT_AUTHORITY_SCHEMA_VERSION) {
    await owner.upgrade.completeStartupUpgradeLogout();
    return report("already-upgraded");
  }
  if (!isUpgradeableAuthoritySchemaVersion(initial.schemaVersion)) throw new Error("profile-stopped-upgrade-version-refused");
  if (closure === undefined) throw new StorageBackupClosureUnprovedError();
  onStage?.("backup");
  const backed = await backupStoppedAuthority(closure, owner, owner.stateRoot, clock, processLockRoot, restore, "schema-migration");
  if (backed.manifests.length !== 1) throw new Error("profile-stopped-upgrade-single-backup-required");
  const manifest = backed.manifests[0];
  if (manifest === undefined) throw new Error("upgrade-verified-backup-required");
  const manifestPath = join(owner.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`);
  const produced = verifyStoppedBackupManifestAtPath(owner, manifestPath);
  inventory = revalidate(produced);
  const verified = await verifyBackupManifestAtPath(owner, manifestPath);
  revalidate(verified);
  onStage?.("migration");
  AuthorityDatabase.stopped.upgradeStopped({ admission: owner, path, processLockRoot, clock,
    expectedFingerprint: initial.authorityContentFingerprint, backup: verified, verifyBackup: verifyStoppedBackupManifestAtPath });
  onStage?.("readback");
  const current = inspect();
  if (current.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || current.authorityGeneration !== initial.authorityGeneration
    || current.installationId !== owner.profileBinding.installationId || current.profileId !== owner.profileBinding.profileId) throw new Error("profile-stopped-upgrade-readback-unproved");
  assertReadyUpgradeInventory(inventory, inspectInventory(), path,
    { kind: "upgraded", sourceFingerprint: initial.authorityContentFingerprint, sourceSchemaVersion: initial.schemaVersion }, verified);
  const compaction = AuthorityDatabase.stopped.compactStopped({ admission: owner, path, processLockRoot, clock, expected: current });
  await owner.upgrade.completeStartupUpgradeLogout();
  return report("upgraded", failedCompaction(compaction));
}

type StoppedMachineControl = ReturnType<RuntimeAdmission["machine"]["beginStoppedMachineControlUpgrade"]>;
export async function upgradeStoppedMachineControl(machine: RuntimeAdmission, input: Readonly<{ plan: boolean; hostFacts: HostConfigFacts }>, clock: Clock,
  composeInventory: (input: Readonly<{ claim: ReturnType<StoppedMachineControl["profileInventory"]>; hostFacts: HostConfigFacts; clock: Clock }>) => { readonly proof: Parameters<StoppedMachineControl["recordProfileInventory"]>[1]; dispose(): void }, createProbe: BrowserProfileProbeFactory) {
  requireRuntimeAdmission(machine).checks.assertExclusive();
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("profile-control-upgrade-machine-membership-unknown");
  const processLockRoot = resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot);
  machine.machine.assertFixedProcessLockRoot(context.workspace, processLockRoot);
  const restore = machine.machine.maintenanceOperation();
  restore.consume();
  const ownsRestore = false;
  let control: ReturnType<RuntimeAdmission["machine"]["beginStoppedMachineControlUpgrade"]> | undefined;
  const inventories: Array<{ dispose(): void }> = [];
  let result: Awaited<ReturnType<StoppedMachineControl["run"]>> | undefined;
  let primary: { error: unknown } | undefined;
  try {
    control = machine.machine.beginStoppedMachineControlUpgrade(restore);
    await control.prepareBrowserInventory(input.plan, createProbe);
    if (!input.plan && (!control.machineControlCurrent() || control.upgradeIntentPresent())) {
      for (const profileId of control.registeredProfileIds()) {
        const claim = control.profileInventory(profileId);
        const inventory = composeInventory({ claim, hostFacts: input.hostFacts, clock });
        inventories.push(inventory);
        control.recordProfileInventory(claim, inventory.proof);
      }
    }
    const report = await control.run(input.plan);
    if (!input.plan && report.state === "upgraded") {
      const readback = await control.run(false);
      if (readback.state !== "current" || readback.profileCount !== report.profileCount || readback.runtimeAccess !== report.runtimeAccess) throw new Error("profile-control-upgrade-readback-failed");
    }
    result = report;
  } catch (error) { primary = { error }; }
  releaseStoppedMachineControlUpgrade(control, restore, ownsRestore, { primary, inventories, admission: machine });
  if (result === undefined) throw new Error("profile-control-upgrade-readback-failed");
  return result;
}
export function releaseStoppedMachineControlUpgrade(control: { release(): void } | undefined, restore: OfflineMaintenanceOperation, ownsRestore: boolean,
  held: Readonly<{ primary?: { readonly error: unknown }; inventories?: readonly { dispose(): void }[]; admission?: RuntimeAdmission }> = {}): void {
  const retain = (errors: readonly unknown[]): never => {
    const failure = retainAuthoritySourceClosure(errors, { restore, admission: { admission: held.admission, control, inventories: held.inventories } });
    held.admission?.retainSourceClosure(failure);
    throw failure;
  };
  if (held.primary !== undefined && hasUnprovedSourceClosure(held.primary.error)) retain([held.primary.error]);
  try { control?.release(); }
  catch (error) { retain(held.primary === undefined ? [error] : [held.primary.error, error]); }
  for (const inventory of held.inventories ?? []) {
    try { inventory.dispose(); }
    catch (error) { retain(held.primary === undefined ? [error] : [held.primary.error, error]); }
  }
  if (ownsRestore) {
    try { restore.release(); }
    catch (error) { retain(held.primary === undefined ? [error] : [held.primary.error, error]); }
  }
  if (held.primary !== undefined) throw held.primary.error;
}
