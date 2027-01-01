import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { existsSync } from "node:fs";
import { join,resolve } from "node:path";
import { z } from "zod";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { prepareStoreUpgrade } from "../admission/stopped-store-witness.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../admission/process-root.js";
import { pendingDiagnosticArtifacts } from "../artifacts/content-addressed-artifact-writer.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { inspectAuthorityBackupReadOnly,openAuthorityBackupSourceReadOnly } from "../sqlite/backup-inspection.js";
import { AuthorityBackupService,reconcileBackupsAfterBrowserClosure,verifyBackupManifestAtPath,verifyStoppedBackupManifestAtPath,type VerifiedBackup } from "../sqlite/backup-service.js";
import { BASELINE_FROM_AUTHORITY_SCHEMA_VERSIONS, isUpgradeableAuthoritySchemaVersion } from "../../../models/config/authority-schema-versions.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../sqlite/migrations.js";
import { requireDatabaseSourcePath } from "../sqlite/recovery-admission.js";
import { assertStoppedBackupClosure,prepareStoppedBackupClosure,readStoppedProfileUpgradeInventory,StorageBackupClosureUnprovedError,type ProfileBrowserClosure,type StoppedBackupClosure } from "./profile-inventory.js";
import { assertReadyUpgradeInventory } from "./upgrade-inventory.js";
export { upgradeStoppedMachineControl, releaseStoppedMachineControlUpgrade } from "./upgrade-machine-control.js";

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

type BackupSource = ReturnType<typeof openAuthorityBackupSourceReadOnly>;

function closeBackupSource(source: BackupSource, primary: { error: unknown } | undefined,
  { admission, restore }: { admission: RuntimeAdmission; restore: OfflineMaintenanceOperation }, verify: () => void) {
  const failures: unknown[] = [];
  try{source.close();}catch(error){failures.push(error);}
  if(failures.length===0)try{verify();}catch(error){failures.push(error);}
  if(failures.length!==0){
    const errors=primary===undefined?failures:[primary.error,...failures];
    if(errors.some(error=>hasUnprovedSourceClosure(error)))throw retainAuthoritySourceClosure(errors,{backupSource:source,admission,restore});
    if(errors.length===1)throw errors[0];
    throw new AggregateError(errors,"authority-backup-source-close-failed",{cause:errors[0]});
  }
  if(primary!==undefined)throw primary.error;
}

export async function backupStoppedAuthority(closure: StoppedBackupClosure, admission: RuntimeAdmission,
  { stateRoot, clock, processLockRoot, restore, trigger }: { stateRoot: string; clock: Clock; processLockRoot: string;
    restore: OfflineMaintenanceOperation; trigger: "schema-migration" | "graceful-drain" }) {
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
    const schemaVersion=AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission: stopped, path: join(stateRoot,"state.db"), processLockRoot, clock }).schemaVersion;
    const source=openAuthorityBackupSourceReadOnly(stopped,join(stateRoot,"state.db"),250,schemaVersion);
    let report: Awaited<ReturnType<AuthorityBackupService["request"]>> | undefined;
    let primary: { error: unknown } | undefined;
    try {report=await new AuthorityBackupService(stopped,source,{directory:join(stateRoot,"backups","authority"), ...(trigger === "graceful-drain" ? { purpose: "clean-shutdown" } : {})},clock)
      .request({trigger,requiredGeneration:source.getMeta().authorityGeneration});
    }catch(error){primary={error};}
    closeBackupSource(source, primary, { admission, restore }, () => {
      verifyHeld();
      requireStopped(stopped, input, clock, true);
    });
    if(report===undefined)throw new Error("upgrade-backup-result-unavailable");
    result=report;
  }catch(error){operationFailure={error};}
  if(operationFailure !== undefined && hasUnprovedSourceClosure(operationFailure.error))throw retainAuthoritySourceClosure([operationFailure.error],{restore,admission:stopped});
  if (stopped !== admission) stopped.release();
  if(operationFailure!==undefined)throw operationFailure.error;
  if(result===undefined)throw new Error("authority-backup-result-missing");
  return result;
}

type Inspection = ReturnType<typeof AuthorityDatabase.stopped.inspectStoppedUpgrade>;

function preflightUpgrade(admission: RuntimeAdmission, path: string, inspection: Inspection) {
  return prepareStoreUpgrade({ admission, path }, { generation: inspection.authorityGeneration,
    schemaVersion: inspection.schemaVersion, fingerprint: inspection.authorityContentFingerprint });
}

async function applyUpgrade({ browserClosure, admission, input, clock, restore, path, inspection }: {
  browserClosure: ProfileBrowserClosure; admission: RuntimeAdmission; input: StorageUpgradeInput; clock: Clock;
  restore: OfflineMaintenanceOperation; path: string; inspection: Inspection | undefined;
}) {
  const report=(state:StorageUpgradeReport["state"],compaction?:StorageUpgradeReport["compaction"])=>StorageUpgradeReportSchema.parse({state,
    fromSchemaVersion:inspection?.schemaVersion??0,toSchemaVersion:CURRENT_AUTHORITY_SCHEMA_VERSION,credentials:"unchanged",...(compaction===undefined?{}:{compaction})});
  if(input.plan)return report("planned");
  admission.machine.assertOfflineMaintenance(restore);
  requireStopped(admission,input,clock);
  if(inspection!==undefined){
    if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) assertMaintenanceCustodyAvailable("schema-upgrade");
    const again=AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission, path, processLockRoot: input.processLockRoot, clock });
    if(again.authorityGeneration!==inspection.authorityGeneration||again.authorityContentFingerprint!==inspection.authorityContentFingerprint)throw new Error("source-changed: re-plan upgrade");
    if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) {
      const expectedPin = preflightUpgrade(admission, path, again);
      const closure = await prepareStoppedBackupClosure(browserClosure, admission, restore, { clock, processLockRoot: input.processLockRoot });
      const backupReport=await backupStoppedAuthority(closure, admission,{ stateRoot: input.stateRoot,clock,processLockRoot: input.processLockRoot,restore,trigger: "schema-migration" });
      const manifest=backupReport.manifests.at(-1);
      if(manifest===undefined)throw new Error("upgrade-verified-backup-required");
      const backup=verifyStoppedBackupManifestAtPath(admission,join(input.stateRoot,"backups","authority",`${manifest.backupFileName}.manifest.json`));
      AuthorityDatabase.stopped.upgradeStopped({ admission, path, processLockRoot: input.processLockRoot, clock,
        expectedPin, expectedFingerprint: inspection.authorityContentFingerprint, backup, verifyBackup: verifyStoppedBackupManifestAtPath });
      requireStopped(admission,input,clock);
      const upgraded=inspectAuthorityBackupReadOnly(admission,path);
      return report("upgraded",failedCompaction(AuthorityDatabase.stopped.compactStopped({ admission, path, processLockRoot: input.processLockRoot, clock, expected: upgraded })));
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
    } });
  }
  if(existsSync(path))throw new Error("source-changed: re-plan upgrade");
  AuthorityDatabase.stopped.initializeProfile(admission, clock);
  return report("initialized");
}

export async function upgradeStorage(browserClosure: ProfileBrowserClosure, admission: RuntimeAdmission, input: StorageUpgradeInput,
  { clock, restore }: { clock: Clock; restore: OfflineMaintenanceOperation }): Promise<StorageUpgradeReport> {
  const sourceAdmission = admission;
  admission.machine.assertOfflineMaintenance(restore); restore.consume();
  const path=join(input.stateRoot,"state.db");
  let result: StorageUpgradeReport | undefined;
  let primary: { error: unknown } | undefined;
  try {
    admission = admission.stopped.forStoppedMaintenance(restore);
    requireRuntimeAdmission(admission).checks.assertStateRoot(input.stateRoot);
    admission.checks.assertReadOnlyAuthorityDatabase(path);requireDatabaseSourcePath(path);
    requireStopped(admission,input,clock);
    const inspection=existsSync(path)?AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission, path, processLockRoot: input.processLockRoot, clock }):undefined;
    result = await applyUpgrade({ browserClosure, admission, input, clock, restore, path, inspection });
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

type ProfileInput = Readonly<{ plan: boolean; hostFacts: HostConfigFacts }>;
type ProfileUpgrade = {
  browserClosure: ProfileBrowserClosure;
  machine: RuntimeAdmission;
  claim: string;
  input: ProfileInput;
  clock: Clock;
  purpose: "manual" | "startup";
  onStage?: (stage: UpgradeStage) => void;
};

export async function upgradeReadyProfileStorage(browserClosure: ProfileBrowserClosure, machine: RuntimeAdmission, claim: string,
  { input, clock }: { input: ProfileInput; clock: Clock }): Promise<StorageUpgradeReport> {
  return AuthorityDatabase.stopped.withUpgradeInspections(() => upgradeRegisteredProfile({ browserClosure, machine, claim, input, clock, purpose: "manual" }));
}

type UpgradeStage = "admission" | "backup-closure" | "backup" | "migration" | "readback";

export async function upgradeProfileAtStartup(browserClosure: ProfileBrowserClosure, machine: RuntimeAdmission, claim: string,
  { hostFacts, clock, onStage }: { hostFacts: HostConfigFacts; clock: Clock; onStage?: (stage: UpgradeStage) => void }): Promise<StorageUpgradeReport> {
  return AuthorityDatabase.stopped.withUpgradeInspections(() => upgradeRegisteredProfile({ browserClosure, machine, claim, input: { plan: false, hostFacts }, clock, purpose: "startup", onStage }));
}

async function upgradeRegisteredProfile(options: ProfileUpgrade): Promise<StorageUpgradeReport> {
  const { browserClosure, machine, claim, input, clock, purpose, onStage } = options;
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
      : machine.upgrade.forStoppedProfileUpgrade({ plan: input.plan, browserClosure: admissionClosure, profileId: claim, restore, clock, hostFacts: input.hostFacts }));
    result = await runReadyProfileUpgrade(options, admission, processLockRoot, restore);
  } catch (error) { primary = { error }; }
  releaseProfileUpgrade(admission, restore, primary);
  if (result === undefined) throw new Error("profile-stopped-upgrade-result-unavailable");
  return result;
}

function releaseProfileUpgrade(admission: RuntimeAdmission | undefined, restore: OfflineMaintenanceOperation,
  primary: { error: unknown } | undefined) {
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) throw retainAuthoritySourceClosure([primary.error], { ...(admission === undefined ? {} : { admission }), restore });
  const failures: unknown[] = [];
  try { admission?.release(); } catch (error) { failures.push(error); }
  try { restore.release(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) throw retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], { ...(admission === undefined ? {} : { admission }), restore });
  if (primary !== undefined) throw primary.error;
}

function verifiedProfileBackup(owner: RuntimeAdmission, backed: Awaited<ReturnType<typeof backupStoppedAuthority>>) {
  if (backed.manifests.length !== 1) throw new Error("profile-stopped-upgrade-single-backup-required");
  const manifest = backed.manifests[0];
  if (manifest === undefined) throw new Error("upgrade-verified-backup-required");
  const manifestPath = join(owner.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`);
  const produced = verifyStoppedBackupManifestAtPath(owner, manifestPath);
  return { manifestPath, produced };
}

function assertReadback(current: Inspection, initial: Inspection, owner: RuntimeAdmission) {
  if (current.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || current.authorityGeneration !== initial.authorityGeneration
    || current.installationId !== owner.profileBinding.installationId || current.profileId !== owner.profileBinding.profileId) throw new Error("profile-stopped-upgrade-readback-unproved");
}

async function runReadyProfileUpgrade({ browserClosure, machine, input, clock, onStage }: ProfileUpgrade,
  owner: RuntimeAdmission, processLockRoot: string, restore: OfflineMaintenanceOperation): Promise<StorageUpgradeReport> {
  const path = join(owner.stateRoot, "state.db");
  const inspect = () => AuthorityDatabase.stopped.inspectStoppedUpgrade({ admission: owner, path, processLockRoot, clock });
  const inspectInventory = () => readStoppedProfileUpgradeInventory({ machine, admission: owner, hostFacts: input.hostFacts, clock, browserClosure });
  const initial = inspect();
  let closure: StoppedBackupClosure | undefined, expectedPin: string | undefined;
  if (!input.plan && isUpgradeableAuthoritySchemaVersion(initial.schemaVersion)) {
    expectedPin = preflightUpgrade(owner, path, initial);
    onStage?.("backup-closure");
    closure = await prepareStoppedBackupClosure(browserClosure, owner, restore, { clock, processLockRoot });
  }
  let inventory = inspectInventory();
  const revalidate = (backup?: VerifiedBackup) => {
    owner.upgrade.assertReadyStoppedProfileUpgradeOwner(machine);
    const current = inspect();
    if (current.schemaVersion !== initial.schemaVersion || current.authorityGeneration !== initial.authorityGeneration
      || current.authorityContentFingerprint !== initial.authorityContentFingerprint) throw new Error("source-changed: re-plan upgrade");
    const currentInventory = inspectInventory();
    assertReadyUpgradeInventory(inventory, currentInventory, path, { publication: { kind: "unchanged" }, backup });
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
  const backed = await backupStoppedAuthority(closure, owner, { stateRoot: owner.stateRoot, clock, processLockRoot, restore, trigger: "schema-migration" });
  const { manifestPath, produced } = verifiedProfileBackup(owner, backed);
  inventory = revalidate(produced);
  const verified = await verifyBackupManifestAtPath(owner, manifestPath);
  revalidate(verified);
  onStage?.("migration");
  AuthorityDatabase.stopped.upgradeStopped({ admission: owner, path, processLockRoot, clock,
    expectedPin, expectedFingerprint: initial.authorityContentFingerprint, backup: verified, verifyBackup: verifyStoppedBackupManifestAtPath });
  onStage?.("readback");
  const current = inspect();
  assertReadback(current, initial, owner);
  assertReadyUpgradeInventory(inventory, inspectInventory(), path,
    { publication: { kind: "upgraded", sourceFingerprint: initial.authorityContentFingerprint, sourceSchemaVersion: initial.schemaVersion }, backup: verified });
  const compaction = AuthorityDatabase.stopped.compactStopped({ admission: owner, path, processLockRoot, clock, expected: current });
  await owner.upgrade.completeStartupUpgradeLogout();
  return report("upgraded", failedCompaction(compaction));
}
