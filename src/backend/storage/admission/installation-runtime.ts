import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { z } from "zod";
import type { LogoutOperationSchema, SignUpOperationSchema } from "../../../models/profiles/profile.js";
import type { StoppedBackupClosure } from "../maintenance/profile-inventory.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import { requireRuntimeAdmission } from "./admission-identity.js";
import type { RuntimeAdmission, StartupRegistrationProof } from "./admission.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock, type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts, assertNoSymlinkComponents } from "./process-root.js";
import { inspectFlatOfflineRunMaintenance as inspectFlatCustody } from "./flat-worker-custody.js";
import { fixedLayoutAdmits, readFixedLayoutIntent, type FixedLayoutIntent } from "../maintenance/fixed-layout.js";
import { createAuthorityRestore } from "./installation/authority-restore-lease.js";
import { assertLayoutMembers, recoverFixedLayoutPublication as recoverLayout,
  fixedLayoutBindings as readFixedLayoutBindings, prepareFixedLayoutPublication as prepareLayoutPublication, type FixedLayoutPublication } from "./installation/fixed-layout-publication.js";
import type { ExclusiveInstallationLease, InstallationLease, InstallationLeaseIdentity, InstallationMode, StoppedControlInspection } from "./installation/installation-types.js";
import { adoptInstallation, prepareInstallationControl, type AuthorityVerifier, type FreshInitializer } from "./installation/installation-adoption.js";
import { createStoppedProfileUpgrade, movingProfileIds } from "./installation/stopped-profile-upgrade.js";
import { createFlatStartClean } from "./installation/flat-start-clean.js";
import { initializeInstallationWorkspace, layoutWitnessLockOwners, settleLoginControl } from "./installation/startup-control-recovery.js";
import { openStoppedProfileControlUpgrade, type StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
import { assertIssuedInstallationLease, assertLoginUpgradeCustody, assertRestoreHeld, hasLocalAdmission, issueInstallationLease, openLeaseCustody, withInstallationControl } from "./installation/lease-custody.js";
import { CONTROL, equalLocator, fail, fixedLockRoot, readLocator, type RuntimePair } from "./installation-locator.js";
import { convertStoppedLogin, layoutRegistry, readMachineRegistry, prepareLeaseMethods, observeColdLogoutLifetime,
  preflightProfileFormats, prepareRegistryWrite, hasPublishedWorkspace, settlePublishedWorkspace } from "./installation-registry.js";
import { bindWorkspaceRegistration } from "./workspace-registration-custody.js";
import { openPredecessorRestore, type PredecessorRestoreClaim } from "./installation/predecessor-restore.js";
export type { ExclusiveInstallationLease, InstallationLease, StoppedControlInspection } from "./installation/installation-types.js";
export type { StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
export type { PredecessorRestoreClaim } from "./installation/predecessor-restore.js";
export type { ExistingAuthorityEvidence, FreshInitializationWitness } from "./installation/installation-adoption.js";
export const recoverFixedLayoutPublication = (workspace: string, lifetime: RuntimeLifetimeLock) => recoverLayout(movingProfileIds, workspace, lifetime);
export const layoutProfileIds = (intent: FixedLayoutIntent, mode: "original" | "later" | "lock-owners", restoreSource?: InstallationLocator) =>
  mode === "lock-owners" ? layoutWitnessLockOwners(intent, restoreSource) : mode === "original" ? assertLayoutMembers(movingProfileIds, intent)
  : movingProfileIds(join(intent.targetWorkspace, ".tracker", "data"), join(intent.targetWorkspace, CONTROL), intent.installationId, layoutRegistry);
export type { FixedLayoutPublication };
export function fixedLayoutBindings(lease: InstallationLease, targetWorkspace: string): FixedLayoutIntent["bindings"] {
  return readFixedLayoutBindings({ lease, readLocator: () => lease.locator }, targetWorkspace);
}
export function prepareFixedLayoutPublication(options: Readonly<{
  lease: InstallationLease; machine: RuntimeAdmission;
  operation: OfflineMaintenanceOperation; input: FixedLayoutIntent;
  sources: readonly Readonly<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }>[];
}>): Promise<FixedLayoutPublication> {
  const { lease } = options;
  return prepareLayoutPublication({ ...options, movingProfileIds, readLocator: () => lease.locator });
}
export function assertInstallationLease(value: InstallationLeaseIdentity): asserts value is InstallationLease { assertIssuedInstallationLease(value); }
type InstallationLifetime = RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
type SharedOptions = Readonly<{ machine?: true; readonlyControl?: true; inspectOnly?: never }>;
type ExclusiveOptions = SharedOptions & Readonly<{
  offlineOperation?: OfflineMaintenanceOperation; stoppedControlForward?: true; defaultPair?: RuntimePair;
  verifyExisting?: AuthorityVerifier; initializeFresh?: FreshInitializer;
  recoverAuthorityRestore?: { operationId: string; restoreAdmission: OfflineMaintenanceOperation };
}>;
type LeaseInput = Readonly<{
  control: string; workspace: string; mode: InstallationMode; lifetime: InstallationLifetime; options: ExclusiveOptions | undefined;
  coldLogoutObservations: ReturnType<typeof observeColdLogoutLifetime>;
}>;
export function acquireStartupPredecessorRestore(claim: PredecessorRestoreClaim) {
  const options = { offlineOperation: claim.restore, stoppedControlForward: true, startupPredecessorRestore: true } as const;
  admitInstallationWorkspace(claim.workspace, "exclusive", claim.lifetime, options);
  return openPredecessorRestore(claim, () => initializeRootInstallationWorkspace(claim.lifetime, claim.workspace, options, observeColdLogoutLifetime(claim.lifetime)));
}
export function acquireInstallation(workspacePath: string, mode: "shared", lifetime: InstallationLifetime, options?: SharedOptions): InstallationLease;
export function acquireInstallation(workspacePath: string, mode: "exclusive", lifetime: RuntimeLifetimeLock, options?: ExclusiveOptions): ExclusiveInstallationLease;
export function acquireInstallation(workspacePath: string, mode: "inspection", lifetime: RuntimeLifetimeLock): StoppedControlInspection;
export function acquireInstallation(workspacePath: string, mode: InstallationMode | "inspection", lifetime: InstallationLifetime, options?: ExclusiveOptions) {
  if (options && "inspectOnly" in options) fail("profile-control-inspection-requires-dedicated-admission");
  if (mode === "inspection") return acquireStoppedControlInspection(workspacePath, lifetime, options);
  const workspace = admitInstallationWorkspace(workspacePath, mode, lifetime, options);
  const input = { workspace, mode, lifetime, options, control: join(workspace, CONTROL), coldLogoutObservations: observeColdLogoutLifetime(lifetime) };
  prepareRuntimeInstallation(input);
  const custody = acquireCustody(input), methods = prepareLeaseMethods(input, custody);
  const shared = assembleSharedLease(input, custody, methods);
  return issueWithRegistrationCustody(mode === "shared" ? shared : assembleExclusiveLease(input, custody, shared, methods.mutate));
}
function prepareRuntimeInstallation({ control, workspace, mode, lifetime, options, coldLogoutObservations }: LeaseInput): void {
  assertStoppedStartup(workspace, mode, lifetime, options);
  try { preflightProfileFormats({ control, workspace, stoppedForward: options?.stoppedControlForward === true }, {
    restoreOperationId: options?.recoverAuthorityRestore?.operationId,
    assertStopped: () => assertStoppedStartup(workspace, mode, lifetime, options),
    assertBackupHeld: () => {
      assertStoppedStartup(workspace, mode, lifetime, options);
      assertRestoreHeld(workspace, options?.offlineOperation);
    },
    settle: locator => settleLoginControl(control, locator, () => {
      assertStoppedStartup(workspace, mode, lifetime, options);
      if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-machine-authority-changed");
    }),
  }); }
  catch (error) { lifetime.retainSourceClosure(error); throw error; }
  if (lifetime instanceof RuntimeLifetimeLock) initializeRootInstallationWorkspace(lifetime, workspace, options, coldLogoutObservations);
  if (mode === "exclusive") {
    if (!(lifetime instanceof RuntimeLifetimeLock)) fail("exclusive-root-lifetime-required");
    lifetime.assertExclusiveWorkspace(workspace);
  } else lifetime.assertWorkspace(workspace);
  prepareInstallationControl(control, workspace, mode, options);
}
function initializeRootInstallationWorkspace(lifetime: RuntimeLifetimeLock, workspace: string, options: Parameters<typeof initializeInstallationWorkspace>[0]["options"],
  coldLogoutObservations: LeaseInput["coldLogoutObservations"]): void {
  initializeInstallationWorkspace({ lifetime, workspace, options, coldLogoutObservations, readLocator: readInstallationLocator, readMachineRegistry });
}
function issueWithRegistrationCustody<T extends InstallationLease>(lease: T): T {
  bindWorkspaceRegistration(lease, {
    inspect(operation, validate) {
      const { workspace, locator } = lease.readInstallationContext();
      return hasPublishedWorkspace({ control: join(workspace, CONTROL), locator, operation, validate });
    },
    complete(operation, restore, proveCredentials, validate) {
      const control = join(lease.readInstallationContext().workspace, CONTROL);
      withInstallationControl(control, held => {
        const assertStopped = () => {
          held.assertHeld();
          assertStoppedMachineMaintenance(lease, restore);
        };
        assertStopped();
        const { locator } = lease.readInstallationContext();
        settlePublishedWorkspace({ control, locator, operation, validate }, {
          assertStopped, readOperations: () => lease.readProfileOperations(), proveCredentials,
        });
      });
    },
  });
  return issueInstallationLease(lease);
}
function admitInstallationWorkspace(workspacePath: string, mode: InstallationMode, lifetime: InstallationLifetime, options: ExclusiveOptions | undefined): string {
  const workspace = realpathSync(workspacePath);
  if (!(lifetime instanceof RuntimeLifetimeLock) && !(lifetime instanceof WorkerRuntimeLifetimeLock)) fail("runtime-lifetime-required");
  lifetime.assertHeld();
  if (resolve(workspacePath) !== workspace) fail("installation workspace must be canonical");
  assertForwardAdmission(workspace, mode, lifetime, options);
  if (!(lifetime instanceof RuntimeLifetimeLock)) return workspace;
  if (mode !== "exclusive" && options?.offlineOperation !== undefined) fail("offline-maintenance-exclusive-root-required");
  lifetime.assertAdmissionOperation(options?.offlineOperation, workspace);
  if (options?.offlineOperation !== undefined) assertNoOldBuildRuntimeArtifacts(workspace);
  return workspace;
}
function assertForwardAdmission(workspace: string, mode: InstallationMode, lifetime: InstallationLifetime, options: ExclusiveOptions | undefined): void {
  const forward = options?.stoppedControlForward === true;
  if (!fixedLayoutAdmits(readFixedLayoutIntent(workspace)?.phase ?? "absent", forward && options?.offlineOperation !== undefined)) fail("fixed-layout-startup-recovery-required");
  if ((mode === "exclusive" || forward) && !(lifetime instanceof RuntimeLifetimeLock)) fail("exclusive-root-lifetime-required");
  if (forward && mode !== "exclusive") fail("stopped-control-forward-exclusive-required");
}
function assertStoppedStartup(workspace: string, mode: InstallationMode, lifetime: InstallationLifetime, options: ExclusiveOptions | undefined): void {
  if (options?.stoppedControlForward === true) {
    if (options.offlineOperation === undefined || !(lifetime instanceof RuntimeLifetimeLock)) fail("offline-maintenance-exclusive-root-required");
    lifetime.assertOfflineMaintenance(options.offlineOperation, workspace);
  }
  if (options?.recoverAuthorityRestore !== undefined) {
    if (!(lifetime instanceof RuntimeLifetimeLock) || mode !== "exclusive" || options.offlineOperation !== options.recoverAuthorityRestore.restoreAdmission) fail("offline-maintenance-exclusive-root-required");
    lifetime.assertOfflineMaintenance(options.recoverAuthorityRestore.restoreAdmission, workspace);
  }
}
function readInstallationLocator(control: string, workspace: string, recovery?: ExclusiveOptions["recoverAuthorityRestore"]) {
  return readLocator(control, workspace, recovery && {
    operationId: recovery.operationId,
    assertHeld: () => assertRestoreHeld(workspace, recovery.restoreAdmission),
  });
}
function acquireCustody({ control, workspace, mode, lifetime, options }: LeaseInput) {
  return openLeaseCustody({ control, workspace, mode, lifetime, options }, () => {
    const resolved = existsSync(join(control, "installation.json"))
      ? readInstallationLocator(control, workspace, mode === "exclusive" ? options?.recoverAuthorityRestore : undefined)
      : mode === "exclusive" && options?.defaultPair
        ? adoptInstallation(control, workspace, {
          defaultPair: options.defaultPair, verifyExisting: options.verifyExisting, initializeFresh: options.initializeFresh, machine: options.machine,
        })
        : fail("installation locator missing");
    if (options?.machine === true) readMachineRegistry(control, resolved, options.readonlyControl !== true);
    return resolved;
  });
}
export type LeaseCustody = ReturnType<typeof acquireCustody>;
function assembleSharedLease({ control, workspace, mode, lifetime }: LeaseInput, custody: LeaseCustody,
  { registryReads, registryPublication, readStartupRegistry, readRegistry, mutate, reclassifyDraft, resumeIncompleteProfileDraft,
    abortUnpublishedProfile, assertProfileAccountDeletionArchiveClear, prepareProfileAccountDeletion,
    deleteProfileAccount, logout, publishRegistration }: ReturnType<typeof prepareLeaseMethods>): InstallationLease {
  const { resolvedLocator: locator, publicLocator, assertHeld, retainSourceClosure } = custody;
  return Object.freeze({
    retainSourceClosure,
    lifetime,
    mode,
    locator: publicLocator,
    assertHeld,
    beginOfflineMaintenance: custody.beginOfflineMaintenance,
    offlineMaintenanceOperation: custody.offlineMaintenanceOperation,
    assertOfflineMaintenance: custody.assertOfflineMaintenance,
    assertFixedProcessLockRoot: custody.assertFixedProcessLockRoot,
    ...createFlatStartClean({ control, workspace, resolvedLocator: locator, assertHeld, readRegistry, assertStoppedMachineMaintenance, mutate,
      convertLogin: (lease, restore) => convertStoppedLogin({ control, workspace, locator }, () => assertLoginUpgradeCustody(control, { lease, restore })),
      locatorCurrent: () => equalLocator(readLocator(control, workspace), locator) }),
    ...registryReads, assertProfileAccountDeletionArchiveClear, prepareProfileAccountDeletion,
    reclassifyIncompleteProfile(profile: RuntimeAdmission) { reclassifyDraft(profile, this); },
    resumeIncompleteProfileDraft(profileId: string, restore: OfflineMaintenanceOperation): boolean {
      return resumeIncompleteProfileDraft(profileId, () => assertStoppedMachineMaintenance(this, restore));
    },
    deleteProfileAccount(profileId, epoch, attempt): void {
      deleteProfileAccount({ profileId, epoch, ...(attempt && { attempt }) }, {
        beginOfflineMaintenance: () => this.beginOfflineMaintenance(),
        assertStopped: restore => assertStoppedMachineMaintenance(this, restore),
      });
    },
    abortUnpublishedProfile,
    ...createStoppedProfileUpgrade({ control, resolvedLocator: locator, mode, assertHeld, mutate, readStartupRegistry, readRegistry,
      locatorCurrent: () => equalLocator(readLocator(control, workspace), locator) }),
    assertColdPendingLogout: logout.assertColdPendingLogout,
    capturePendingProfileLogout: logout.capturePendingProfileLogout,
    completeStoppedLogout(admission: RuntimeAdmission, input: z.infer<typeof LogoutOperationSchema>, restore: OfflineMaintenanceOperation, source: AuthorityDatabase): void {
      logout.completeStoppedLogout(this, { admission, input, restore, source });
    },
    publishStoppedLogoutSettlement(options: Parameters<InstallationLease["publishStoppedLogoutSettlement"]>[0]): void {
      logout.publishStoppedLogoutSettlement(this, options);
    },
    ...registryPublication,
    publishProfileRegistration(operation: z.infer<typeof SignUpOperationSchema>, profile: RuntimeAdmission, proof?: StartupRegistrationProof) {
      publishRegistration(operation, scope => requireRuntimeAdmission(profile, scope).profiles.readProfileRegistration(this, operation, scope, proof));
    },
    readInstallationContext: custody.readInstallationContext,
    release: custody.release,
  });
}
function assembleExclusiveLease({ control, workspace, options }: LeaseInput, custody: LeaseCustody,
  shared: InstallationLease, mutate: ReturnType<typeof prepareLeaseMethods>["mutate"]): ExclusiveInstallationLease {
  const { resolvedLocator: locator, assertHeld, assertLocalRestoreHeld } = custody;
  return Object.freeze({
    ...shared,
    ...createAuthorityRestore({
      control, workspace, resolvedLocator: locator, assertHeld, assertRestoreHeld: assertLocalRestoreHeld, mutate,
      recoveryId: options?.recoverAuthorityRestore?.operationId,
      recovers: restore => options?.recoverAuthorityRestore?.restoreAdmission === restore,
      readRegistry: () => readMachineRegistry(control, locator, false),
      publishInvalidatedRegistry: (before, next) => prepareRegistryWrite(locator, before, next, "profile-authority-restored")(),
    }),
  });
}
export function inspectFlatOfflineRunMaintenance(workspacePath: string) {
  return inspectFlatCustody(workspacePath, readLocator);
}
export function assertStoppedMachineMaintenance(lease: InstallationLease, restore: OfflineMaintenanceOperation): void {
  assertInstallationLease(lease);
  if (lease.mode !== "exclusive") fail("profile-control-upgrade-runtime-active");
  const workspace = lease.readInstallationContext().workspace;
  assertRestoreHeld(workspace, restore);
  if (!(lease.lifetime instanceof RuntimeLifetimeLock)) fail("offline-maintenance-exclusive-root-required");
  lease.lifetime.assertOfflineMaintenance(restore, workspace);
  if (!equalLocator(readLocator(join(workspace, CONTROL), workspace), lease.locator)) fail("profile-control-upgrade-locator-changed");
}
export function acquireStoppedProfileControlUpgrade(workspacePath: string, restore: OfflineMaintenanceOperation, lifetime: RuntimeLifetimeLock, heldLease?: InstallationLease): StoppedProfileControlUpgradeAdmission {
  return openStoppedProfileControlUpgrade({ workspacePath, restore, lifetime, heldLease, readLocator,
    readMachineRegistry(control, locator, lease) {
      assertInstallationLease(lease);
      const workspace = lease.readInstallationContext().workspace;
      convertStoppedLogin({ control, workspace, locator }, () => assertLoginUpgradeCustody(control, { lease, restore }));
      return readMachineRegistry(control, locator, false);
    },
    acquireLease: workspace => acquireInstallation(workspace, "exclusive", lifetime, { stoppedControlForward: true, offlineOperation: restore }) });
}
function acquireStoppedControlInspection(workspace: string, lifetime: InstallationLifetime, options: unknown): StoppedControlInspection {
  if (options !== undefined || !(lifetime instanceof RuntimeLifetimeLock)) fail("profile-control-inspection-requires-stopped-custody");
  if (resolve(workspace) !== workspace || realpathSync(workspace) !== workspace) fail("installation workspace must be canonical");
  if (!fixedLayoutAdmits(readFixedLayoutIntent(workspace)?.phase ?? "absent", true)) fail("fixed-layout-startup-recovery-required");
  const control = join(workspace, CONTROL);
  if (hasLocalAdmission(control)) fail("installation lease busy");
  const operation = lifetime.beginWorkspaceInspection(workspace);
  const assertStopped = () => {
    operation.assertHeld();
    assertNoOldBuildRuntimeArtifacts(workspace);
  };
  const refuse = () => fail("profile-control-inspection-read-only");
  try {
    assertStopped();
    assertNoSymlinkComponents(control);
    prepareInstallationControl(control, workspace, "shared");
    preflightProfileFormats({ control, workspace, stoppedForward: true, inspectOnly: true }, { restoreOperationId: undefined, assertStopped, assertBackupHeld: refuse, settle: refuse });
    const locator = Object.freeze(readLocator(control, workspace)), context = Object.freeze({ workspace, locator });
    const lease = Object.freeze({ locator, lifetime, mode: "exclusive" as const, assertHeld: assertStopped,
      retainSourceClosure: (error: unknown) => lifetime.retainSourceClosure(error), release: operation.release,
      readInstallationContext() {
        assertStopped();
        return context;
      } });
    return Object.freeze({ locator, operation, assertHeld: lease.assertHeld, release: lease.release,
      retainSourceClosure: lease.retainSourceClosure, readInstallationContext: lease.readInstallationContext,
      assertFixedProcessLockRoot(target: string, root: string) {
        assertStopped();
        if (target !== workspace || root !== fixedLockRoot(workspace) || !existsSync(root) || !equalLocator(readLocator(control, workspace), locator)) fail("fixed process lock root does not match installation");
      },
      beginUpgrade(held: OfflineMaintenanceOperation) {
        if (held !== operation) fail("offline-maintenance-unissued");
        return openStoppedProfileControlUpgrade({ workspacePath: workspace, restore: operation, lifetime, heldLease: lease, readLocator, inspection: true, acquireLease: refuse,
          readMachineRegistry: (directory, current) => readMachineRegistry(directory, current, false) });
      },
    });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) lifetime.retainSourceClosure(error);
    else operation.release();
    throw error;
  }
}
