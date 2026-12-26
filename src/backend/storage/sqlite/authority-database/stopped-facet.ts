import { inspectAuthorityIdentityReadOnly, inspectExistingReadOnly, inspectSpanRunsReadOnly, inspectTimelinePageReadOnly } from "./read-only-inspections.js";
import { inspectPreservedRecoveryEvidenceReadOnly, inspectTimelineReadOnly } from "./recovery-evidence-inspections.js";
import { checkpointsFor } from "./startup-checkpoints.js";
import { convertEvidenceSchemas } from "./evidence-schema-conversion.js";
import { inspectEvidenceSchemaUpgrade } from "./evidence-schema-inspection.js";
import { classifyStartupFailure, inspectRegisteredPersonAtStartup, issueShutdownStartupReceipt, removeShutdownStartupReceipt, registeredPersonEvidencePlans, takeShutdownEvidencePlan, repairMissingRunSearchProjection, sealRegisteredPersonEvidencePlan, startupRecoveryIdle } from "./registered-person-startup.js";
import { compactStopped, consumeStartupLogoutConversion, inspectStoppedUpgrade, prepareStartupLogoutConversion,
  reclaimProfileDiagnostics, reclaimStoppedDiagnostics, upgradeStopped } from "./stopped-upgrades.js";
import { readFlatArchiveInventory } from "./flat-archive-inventory.js";
import { cancelQueuedRunsNative6, readFlatQueuedRunCancellation } from "./flat-queued-run-cancellation.js";
import { readIncompleteOnboardingInventory, readProfileMaintenanceInventory, readProfileRestoreBrowserInventory, readProfileSessionLeases,
  readRestoreCandidateInventory, readStoppedBrowserInventory,
} from "./stopped-inventories.js";
import type { TimelineAuthorityVisit } from "../authority-doctor-reads.js";
import { type LogoutOperation } from "../../../../models/profiles/profile.js";
import { type RuntimeAdmission } from "../../admission/admission.js";
import { type InstallationLease } from "../../admission/installation.js";
import { type OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import type { ProfileBrowserClosure } from "../../maintenance/profile-inventory.js";
import { authoritySourceDatabaseIdentity,type AuthorityBackupExpectedSource } from "../database-identity.js";
import { type Clock } from "../../../../rules/time/clock.js";
import { type AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { VerifiedBackup } from "../backup-service.js";
import { type AuthorityCopyInspection, type SpanAuthorityReadSnapshot, type SpanAuthorityRunRoot } from "../recovery-contracts.js";
import { type StartupFailureClassification } from "../authority-errors.js";
import { upgradeInspections, type VerifiedUpgradeImage, type NativeInspection } from "../authority-inspection.js";
import { type AuthorityReadIdentitySnapshot } from "../authority-stopped-reads.js";
import { type StartupLogoutConversion } from "../authority-upgrades.js";
import type { bindStoppedOpens } from "./stopped-profile-open.js";
type ConvertStartupLogout = OpenedStoppedAuthority["convertStartupUpgradeLogout"];
type OpenedStoppedAuthority = ReturnType<typeof bindStoppedOpens>["stopped"];
type WithoutFirst<F extends (...args: never[]) => unknown> = Parameters<F> extends [unknown, ...infer Rest] ? Rest : never;

async function stoppedWithUpgradeInspections<T>(work: () => Promise<T>, shutdownBackupSourcePath?: string): Promise<T> {
  if (shutdownBackupSourcePath === undefined && upgradeInspections.getStore()?.active) return work();
  const scope = { active: true, images: new Map<string, VerifiedUpgradeImage>(), backupCopies: new Map<string, NativeInspection>(), shutdownBackupSourcePath };
  try { return await upgradeInspections.run(scope, work); }
  finally { scope.active = false; scope.images.clear(); scope.backupCopies.clear(); }
}

function stoppedReadIncompleteOnboardingInventory(admission: RuntimeAdmission) {
  return readIncompleteOnboardingInventory(admission);
}

function stoppedReadProfileMaintenanceInventory(admission: RuntimeAdmission) {
  return readProfileMaintenanceInventory(admission);
}

function stoppedReadProfileSessionLeases(admission: RuntimeAdmission) {
  return readProfileSessionLeases(admission);
}

function stoppedReadProfileRestoreBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, restore: OfflineMaintenanceOperation) {
  return readProfileRestoreBrowserInventory(admission, processLockRoot, restore);
}

function stoppedReadRestoreCandidateInventory(owner: RuntimeAdmission, copy: RuntimeAdmission, path: string, operation: OfflineMaintenanceOperation) {
  return readRestoreCandidateInventory(owner, copy, path, operation);
}

function stoppedReadStoppedBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, clock: Clock) {
  return readStoppedBrowserInventory(admission, processLockRoot, clock);
}

async function stoppedReadFlatQueuedRunCancellation(path: string) {
  return readFlatQueuedRunCancellation(path);
}

async function stoppedCancelQueuedRunsNative6(options: { browserClosure: ProfileBrowserClosure,
  lease: InstallationLease, restore: OfflineMaintenanceOperation, expectedDigest: string, clock: Clock }) {
  const { browserClosure, lease, restore, expectedDigest, clock } = options;
  return cancelQueuedRunsNative6({ browserClosure, lease, restore, expectedDigest, clock });
}

function stoppedReadFlatArchiveInventory(path: string, restore: OfflineMaintenanceOperation) {
  return readFlatArchiveInventory(path, restore);
}

function stoppedSourceDatabaseIdentity(source: AuthorityBackupExpectedSource): string {
  return authoritySourceDatabaseIdentity(source);
}

function stoppedInspectExistingReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs = 250, workbookPayloads = true): AuthorityCopyInspection {
  return inspectExistingReadOnly(admission, path, busyTimeoutMs, workbookPayloads);
}

function stoppedClassifyStartupFailure(machine: RuntimeAdmission, profileId: string): StartupFailureClassification {
  return classifyStartupFailure(machine, profileId);
}

function stoppedRepairMissingRunSearchProjection(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock): void {
  repairMissingRunSearchProjection(admission, operation, clock);
}

function stoppedInspectRegisteredPersonAtStartup(machine: RuntimeAdmission, profileId: string, startupBuild?: string) {
  return inspectRegisteredPersonAtStartup(machine, profileId, () => checkpointsFor(machine), startupBuild);
}

async function prepareBoundStartupLogout(convertLogout: ConvertStartupLogout, admission: RuntimeAdmission, operation: LogoutOperation): Promise<StartupLogoutConversion | undefined> {
  return prepareStartupLogoutConversion(admission, operation, convertLogout);
}

function consumeBoundStartupLogout(convertLogout: ConvertStartupLogout, conversion: StartupLogoutConversion, lease: InstallationLease) {
  return consumeStartupLogoutConversion(conversion, lease, convertLogout);
}

function stoppedInspectEvidenceSchemaUpgrade(admission: RuntimeAdmission, descriptors: readonly AnyWorkflowDescriptor[]) {
  return inspectEvidenceSchemaUpgrade(admission, descriptors, registeredPersonEvidencePlans(admission));
}

function stoppedConvertEvidenceSchemas(inspectEvidence: typeof inspectEvidenceSchemaUpgrade, options: { admission: RuntimeAdmission,
  descriptors: readonly AnyWorkflowDescriptor[], processLockRoot: string, clock: Clock, expectedFingerprint: string,
  backup: VerifiedBackup, verifyBackup: (admission: RuntimeAdmission, path: string) => VerifiedBackup }): void {
  const { admission, descriptors, processLockRoot, clock, expectedFingerprint, backup, verifyBackup } = options;
  convertEvidenceSchemas({ admission, descriptors, processLockRoot, clock, expectedFingerprint, backup, verifyBackup,
    inspect: inspectEvidence });
}

function inspectBoundStoppedUpgrade(options: { admission: RuntimeAdmission, path: string, processLockRoot: string, clock: Clock, snapshotLifetime?: "operation" | "reader" }) {
  const { admission, path, processLockRoot, clock, snapshotLifetime = "operation" } = options;
  return inspectStoppedUpgrade({ admission, path, processLockRoot, clock, snapshotLifetime });
}

function stoppedUpgradeStopped(inspectUpgrade: typeof inspectBoundStoppedUpgrade, options: { admission: RuntimeAdmission, path: string,
  processLockRoot: string, clock: Clock, expectedFingerprint?: string, backup?: VerifiedBackup, verifyBackup?: (admission: RuntimeAdmission, manifestPath: string) => VerifiedBackup }) {
  const { admission, path, processLockRoot, clock, expectedFingerprint, backup, verifyBackup } = options;
  return upgradeStopped({ admission, path, processLockRoot, clock, expectedFingerprint, backup, verifyBackup },
    inspectUpgrade);
}

function stoppedCompactStopped(inspectUpgrade: typeof inspectBoundStoppedUpgrade, options: { admission: RuntimeAdmission, path: string,
  processLockRoot: string, clock: Clock, expected: Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }> }): "compacted" | "failed" | undefined {
  const { admission, path, processLockRoot, clock, expected } = options;
  return compactStopped({ admission, path, processLockRoot, clock, expected }, inspectUpgrade);
}

function stoppedInspectAuthorityReadIdentityReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs = 250): AuthorityReadIdentitySnapshot {
  return inspectAuthorityIdentityReadOnly(admission, path, busyTimeoutMs);
}

function stoppedInspectSpanRunAuthorityReadOnly(admission: RuntimeAdmission, path: string, roots: readonly SpanAuthorityRunRoot[], busyTimeoutMs = 250): SpanAuthorityReadSnapshot {
  return inspectSpanRunsReadOnly(admission, path, roots, busyTimeoutMs);
}

function stoppedInspectTimelinePageReadOnly(admission: RuntimeAdmission, path: string, input: unknown, pageCount = 1) {
  return inspectTimelinePageReadOnly(admission, path, input, pageCount);
}

function stoppedInspectTimelineReadOnly(options: { admission: RuntimeAdmission, path: string, visit: TimelineAuthorityVisit, busyTimeoutMs?: number, includeRecoveryEvidence?: boolean }) {
  const { admission, path, visit, busyTimeoutMs = 250, includeRecoveryEvidence = false } = options;
  return inspectTimelineReadOnly({ admission, path, visit, busyTimeoutMs, includeRecoveryEvidence });
}

function stoppedInspectPreservedRecoveryEvidenceReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs = 250) {
  return inspectPreservedRecoveryEvidenceReadOnly(admission, path, busyTimeoutMs);
}

function stoppedReclaimStoppedDiagnostics(options: { admission: RuntimeAdmission, path: string, processLockRoot: string, clock: Clock, operation: OfflineMaintenanceOperation }): number {
  const { admission, path, processLockRoot, clock, operation } = options;
  return reclaimStoppedDiagnostics({ admission, path, processLockRoot, clock, operation });
}

export function bindStoppedFacet(opened: OpenedStoppedAuthority) {
  const stopped = {
    ...opened,
    withUpgradeInspections: stoppedWithUpgradeInspections,
    readIncompleteOnboardingInventory: stoppedReadIncompleteOnboardingInventory,
    readProfileMaintenanceInventory: stoppedReadProfileMaintenanceInventory,
    readProfileSessionLeases: stoppedReadProfileSessionLeases,
    readProfileRestoreBrowserInventory: stoppedReadProfileRestoreBrowserInventory,
    readRestoreCandidateInventory: stoppedReadRestoreCandidateInventory,
    readStoppedBrowserInventory: stoppedReadStoppedBrowserInventory,
    readFlatQueuedRunCancellation: stoppedReadFlatQueuedRunCancellation,
    cancelQueuedRunsNative6: stoppedCancelQueuedRunsNative6,
    readFlatArchiveInventory: stoppedReadFlatArchiveInventory,
    sourceDatabaseIdentity: stoppedSourceDatabaseIdentity,
    inspectExistingReadOnly: stoppedInspectExistingReadOnly,
    classifyStartupFailure: stoppedClassifyStartupFailure,
    repairMissingRunSearchProjection: stoppedRepairMissingRunSearchProjection,
    inspectRegisteredPersonAtStartup: stoppedInspectRegisteredPersonAtStartup,
    removeShutdownStartupReceipt,
    issueShutdownStartupReceipt,
    takeShutdownEvidencePlan,
    prepareStartupLogoutConversion: (...args: WithoutFirst<typeof prepareBoundStartupLogout>): ReturnType<typeof prepareBoundStartupLogout> => prepareBoundStartupLogout((...call) => stopped.convertStartupUpgradeLogout(...call), ...args),
    consumeStartupLogoutConversion: (...args: WithoutFirst<typeof consumeBoundStartupLogout>): ReturnType<typeof consumeBoundStartupLogout> => consumeBoundStartupLogout((...call) => stopped.convertStartupUpgradeLogout(...call), ...args),
    inspectEvidenceSchemaUpgrade: stoppedInspectEvidenceSchemaUpgrade,
    sealStartupEvidencePlan: sealRegisteredPersonEvidencePlan,
    startupRecoveryIdle,
    convertEvidenceSchemas: (...args: WithoutFirst<typeof stoppedConvertEvidenceSchemas>): ReturnType<typeof stoppedConvertEvidenceSchemas> => stoppedConvertEvidenceSchemas((admission, descriptors) => stopped.inspectEvidenceSchemaUpgrade(admission, descriptors), ...args),
    inspectStoppedUpgrade: inspectBoundStoppedUpgrade,
    upgradeStopped: (...args: WithoutFirst<typeof stoppedUpgradeStopped>): ReturnType<typeof stoppedUpgradeStopped> => stoppedUpgradeStopped((...call) => stopped.inspectStoppedUpgrade(...call), ...args),
    compactStopped: (...args: WithoutFirst<typeof stoppedCompactStopped>): ReturnType<typeof stoppedCompactStopped> => stoppedCompactStopped((...call) => stopped.inspectStoppedUpgrade(...call), ...args),
    inspectAuthorityReadIdentityReadOnly: stoppedInspectAuthorityReadIdentityReadOnly,
    inspectSpanRunAuthorityReadOnly: stoppedInspectSpanRunAuthorityReadOnly,
    inspectTimelinePageReadOnly: stoppedInspectTimelinePageReadOnly,
    inspectTimelineReadOnly: stoppedInspectTimelineReadOnly,
    inspectPreservedRecoveryEvidenceReadOnly: stoppedInspectPreservedRecoveryEvidenceReadOnly,
    reclaimStoppedDiagnostics: stoppedReclaimStoppedDiagnostics,
    reclaimProfileDiagnostics,
  } as const;
  return stopped;
}
