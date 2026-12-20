import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { z } from "zod";
import type { LogoutOperationSchema, SignUpOperationSchema } from "../../../models/profiles/profile.js";
import type { StoppedBackupClosure } from "../maintenance/profile-inventory.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import { requireRuntimeAdmission } from "./admission-identity.js";
import type { RuntimeAdmission, StartupRegistrationProof } from "./admission.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock, type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts } from "./process-root.js";
import { inspectFlatOfflineRunMaintenance as inspectFlatCustody } from "./flat-worker-custody.js";
import { fixedLayoutAdmits, readFixedLayoutIntent, type FixedLayoutIntent } from "../maintenance/fixed-layout.js";
import { createAuthorityRestore } from "./installation/authority-restore-lease.js";
import { fixedLayoutBindings as readFixedLayoutBindings, prepareFixedLayoutPublication as prepareLayoutPublication, type FixedLayoutPublication } from "./installation/fixed-layout-publication.js";
import type { ExclusiveInstallationLease, InstallationLease, InstallationLeaseIdentity, InstallationMode } from "./installation/installation-types.js";
import { adoptInstallation, prepareInstallationControl, type AuthorityVerifier, type FreshInitializer } from "./installation/installation-adoption.js";
import { createStoppedProfileUpgrade } from "./installation/stopped-profile-upgrade.js";
import { createFlatStartClean } from "./installation/flat-start-clean.js";
import { initializeInstallationWorkspace, settleLoginControl } from "./installation/startup-control-recovery.js";
import { openStoppedProfileControlUpgrade, type StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
import { assertIssuedInstallationLease, assertRestoreHeld, issueInstallationLease, openLeaseCustody } from "./installation/lease-custody.js";
import { CONTROL, equalLocator, fail, readLocator, type RuntimePair } from "./installation-locator.js";
import { convertStoppedLogin, readMachineRegistry, prepareLeaseMethods, observeColdLogoutLifetime, preflightProfileFormats, prepareRegistryWrite } from "./installation-registry.js";

export type { ExclusiveInstallationLease, InstallationLease } from "./installation/installation-types.js";
export type { StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
export type { ExistingAuthorityEvidence, FreshInitializationWitness } from "./installation/installation-adoption.js";
export { consumeFixedLayoutPublication, recoverFixedLayoutPublication, type FixedLayoutPublication } from "./installation/fixed-layout-publication.js";

export function fixedLayoutBindings(lease: InstallationLease, targetWorkspace: string): FixedLayoutIntent["bindings"] {
  return readFixedLayoutBindings({ lease, readLocator: () => lease.locator }, targetWorkspace);
}

export function prepareFixedLayoutPublication(options: Readonly<{
  lease: InstallationLease;
  machine: RuntimeAdmission;
  operation: OfflineMaintenanceOperation;
  input: FixedLayoutIntent;
  sources: readonly Readonly<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }>[];
}>): Promise<FixedLayoutPublication> {
  const { lease } = options;
  return prepareLayoutPublication({ ...options, readLocator: () => lease.locator });
}
export function assertInstallationLease(value: InstallationLeaseIdentity): asserts value is InstallationLease {
  assertIssuedInstallationLease(value);
}

type InstallationLifetime = RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
type SharedOptions = Readonly<{ machine?: true; readonlyControl?: true }>;
type ExclusiveOptions = SharedOptions & Readonly<{
  offlineOperation?: OfflineMaintenanceOperation; stoppedControlForward?: true; defaultPair?: RuntimePair;
  verifyExisting?: AuthorityVerifier; initializeFresh?: FreshInitializer;
  recoverAuthorityRestore?: { operationId: string; restoreAdmission: OfflineMaintenanceOperation };
}>;
type LeaseInput = Readonly<{
  control: string; workspace: string; mode: InstallationMode; lifetime: InstallationLifetime; options: ExclusiveOptions | undefined;
  coldLogoutObservations: ReturnType<typeof observeColdLogoutLifetime>;
}>;

export function acquireInstallation(workspacePath: string, mode: "shared", lifetime: InstallationLifetime, options?: SharedOptions): InstallationLease;
export function acquireInstallation(workspacePath: string, mode: "exclusive", lifetime: RuntimeLifetimeLock, options?: ExclusiveOptions): ExclusiveInstallationLease;
export function acquireInstallation(workspacePath: string, mode: InstallationMode, lifetime: InstallationLifetime, options?: ExclusiveOptions): InstallationLease | ExclusiveInstallationLease {
  const workspace = admitInstallationWorkspace(workspacePath, mode, lifetime, options);
  const coldLogoutObservations = observeColdLogoutLifetime(lifetime);
  assertStoppedStartup(workspace, mode, lifetime, options);
  const root = join(workspace, CONTROL);
  try { preflightProfileFormats(root, workspace, options?.stoppedControlForward === true, {
    restoreOperationId: options?.recoverAuthorityRestore?.operationId,
    settle: locator => settleLoginControl(root, locator, () => {
      assertStoppedStartup(workspace, mode, lifetime, options);
      if (!equalLocator(readLocator(root, workspace), locator)) fail("profile-machine-authority-changed");
    }),
  }); }
  catch (error) { lifetime.retainSourceClosure(error); throw error; }
  if (lifetime instanceof RuntimeLifetimeLock) initializeInstallationWorkspace({
    lifetime, workspace, options, coldLogoutObservations, readLocator: readInstallationLocator, readMachineRegistry,
  });
  lifetime.assertWorkspace(workspace);
  if (mode === "exclusive") {
    if (!(lifetime instanceof RuntimeLifetimeLock)) fail("exclusive-root-lifetime-required");
    lifetime.assertExclusiveWorkspace(workspace);
  }
  const control = join(workspace, CONTROL);
  prepareInstallationControl(control, workspace, mode, options);
  const input = { control, workspace, mode, lifetime, options, coldLogoutObservations };
  const custody = acquireCustody(input);
  const methods = prepareLeaseMethods(input, custody);
  const shared = assembleSharedLease(input, custody, methods);
  if (mode === "shared") return issueInstallationLease(shared);
  return issueInstallationLease(assembleExclusiveLease(input, custody, shared, methods.mutate));
}

function admitInstallationWorkspace(workspacePath: string, mode: InstallationMode, lifetime: InstallationLifetime, options: ExclusiveOptions | undefined): string {
  const workspace = realpathSync(workspacePath);
  if (!(lifetime instanceof RuntimeLifetimeLock) && !(lifetime instanceof WorkerRuntimeLifetimeLock)) fail("runtime-lifetime-required");
  lifetime.assertHeld();
  if (resolve(workspacePath) !== workspace) fail("installation workspace must be canonical");
  const layout = readFixedLayoutIntent(workspace);
  if (!fixedLayoutAdmits(layout?.phase ?? "absent", options?.stoppedControlForward === true && options.offlineOperation !== undefined)) fail("fixed-layout-startup-recovery-required");
  assertInstallationMode(workspace, mode, lifetime, options);
  return workspace;
}

function assertInstallationMode(workspace: string, mode: InstallationMode, lifetime: InstallationLifetime, options: ExclusiveOptions | undefined): void {
  if ((mode === "exclusive" || options?.stoppedControlForward === true) && !(lifetime instanceof RuntimeLifetimeLock)) fail("exclusive-root-lifetime-required");
  if (options?.stoppedControlForward === true && mode !== "exclusive") fail("stopped-control-forward-exclusive-required");
  if (lifetime instanceof RuntimeLifetimeLock) {
    if (mode !== "exclusive" && options?.offlineOperation !== undefined) fail("offline-maintenance-exclusive-root-required");
    lifetime.assertAdmissionOperation(options?.offlineOperation, workspace);
    if (options?.offlineOperation !== undefined) assertNoOldBuildRuntimeArtifacts(workspace);
  }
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
  return openLeaseCustody({
    control, workspace, mode, lifetime, options,
  }, () => {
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
    abortUnpublishedProfile, deleteProfileAccount, logout, publishRegistration }: ReturnType<typeof prepareLeaseMethods>): InstallationLease {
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
      convertLogin: (lease, restore) => convertStoppedLogin(control, locator, true, { lease, restore }),
      locatorCurrent: () => equalLocator(readLocator(control, workspace), locator) }),
    ...registryReads,
    reclassifyIncompleteProfile(profile: RuntimeAdmission) { reclassifyDraft(profile, this); },
    resumeIncompleteProfileDraft(profileId: string, restore: OfflineMaintenanceOperation): boolean {
      return resumeIncompleteProfileDraft(profileId, () => assertStoppedMachineMaintenance(this, restore));
    },
    deleteProfileAccount(profileId: string, epoch: number): void {
      deleteProfileAccount(profileId, epoch, {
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
      convertStoppedLogin(control, locator, true, { lease, restore });
      return readMachineRegistry(control, locator, false);
    },
    acquireLease: workspace => acquireInstallation(workspace, "exclusive", lifetime, { stoppedControlForward: true, offlineOperation: restore }) });
}
