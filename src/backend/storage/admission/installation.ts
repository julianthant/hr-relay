import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { z } from "zod";
import type { LogoutOperationSchema, SignUpOperationSchema } from "../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { PrivateFileLock } from "../configuration/credential-safe-file.js";
import type { StoppedBackupClosure } from "../maintenance/profile-inventory.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import { requireRuntimeAdmission } from "./admission-identity.js";
import type { RuntimeAdmission, StartupRegistrationProof } from "./admission.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock, type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts } from "./process-root.js";
import { inspectFlatOfflineRunMaintenance as inspectFlatCustody } from "./flat-worker-custody.js";
import { fixedLayoutAdmits, readFixedLayoutIntent, type FixedLayoutIntent } from "../maintenance/fixed-layout.js";
import { checkRestoreInput, JournalSchema } from "./installation/authority-restore-evidence.js";
import { createAuthorityRestore } from "./installation/authority-restore-lease.js";
import { fail, readStrict } from "./installation/control-files.js";
import { fixedLayoutBindings as readFixedLayoutBindings, prepareFixedLayoutPublication as prepareLayoutPublication, type FixedLayoutPublication } from "./installation/fixed-layout-publication.js";
import type { ExclusiveInstallationLease, InstallationLease, InstallationLeaseIdentity, InstallationMode } from "./installation/installation-types.js";
import { assertIssuedInstallationLease, assertRestoreHeld, issueInstallationLease, openLeaseCustody } from "./installation/lease-custody.js";
import { epochsOf, equalLocator, rawLocator, type InstallationLocator } from "./installation/locator-records.js";
import {
  assertKnownDefaults, checkMarker, CONTROL, FENCE, type RuntimePair
} from "./installation/root-ownership.js";

import { createProfileRegistryProof } from "./installation/profile-registry-proof.js";
import { adoptInstallation, prepareInstallationControl, type AuthorityVerifier, type FreshInitializer } from "./installation/installation-adoption.js";
import { createStoppedProfileLogout, observeColdLogoutLifetime } from "./installation/stopped-profile-logout.js";
import { createStoppedProfileUpgrade } from "./installation/stopped-profile-upgrade.js";
import { createFlatStartClean } from "./installation/flat-start-clean.js";
import { preflightProfileFormats, readStoppedRegistry } from "./installation/profile-control-preflight.js";
import { createMachineRegistry } from "./installation/machine-registry.js";
import { createProfileAccountDeletion } from "./installation/profile-account-deletion.js";
import { createProfileDraftPublication, prepareIncompleteProfileDraft } from "./installation/profile-draft.js";
import { assertOnboardingFinishPublicationDocument, createProfileOnboardingFinish } from "./installation/profile-onboarding-finish.js";
import { createRegistryPublication, prepareProfileRegistryPublication, prepareRegistryWrite } from "./installation/registry-publication.js";
import { initializeInstallationWorkspace } from "./installation/startup-control-recovery.js";
import { openStoppedProfileControlUpgrade, type StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
export type { ExclusiveInstallationLease, InstallationLease } from "./installation/installation-types.js";
export { requireStoppedControlProfileInventory, type StoppedControlProfileInventory } from "./installation/control-upgrade-inventory.js";
export type { StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
export {
  AUTHORITY_RESTORE_EVENTS, AuthorityRestoreInputSchema, AuthorityRestoreJournalSchema, authorityRestoreStageOf,
  authorityRestoreTransition, readAuthorityRestoreJournal,
  type AuthorityRestoreEvent, type AuthorityRestoreInput, type AuthorityRestoreStage, type AuthorityRestoreTransition,
  type AuthorityRestoreVerifier, type ProfileRestoreContext,
} from "./installation/authority-restore-evidence.js";
export { controlUpgradeReceiptSchema, controlUpgradeStep, type ControlUpgradeEvent, type ControlUpgradePhase } from "./installation/control-upgrade-receipt.js";
export type { ExistingAuthorityEvidence, FreshInitializationWitness } from "./installation/installation-adoption.js";
export { readProfilePublicationRegistry, type ProfilePublicationRead } from "./installation/machine-registry.js";
export { PROFILE_CUSTODY_PROOF } from "./installation/profile-registry-proof.js";
export { consumeFixedLayoutPublication, recoverFixedLayoutPublication, type FixedLayoutPublication } from "./installation/fixed-layout-publication.js";
export { withDefaultLayoutSource } from "./installation/locator-records.js";
export { RUNTIME_ROOT_AUTHORITY_ENTRY_NAMES, type RuntimePair } from "./installation/root-ownership.js";

const { readMachineRegistry, openProfilePublicationRead } = createMachineRegistry({
  prepareRegistryPublication: prepareProfileRegistryPublication,
  assertOnboardingFinish: assertOnboardingFinishPublicationDocument,
  prepareIncompleteDraft: prepareIncompleteProfileDraft,
});

export type RuntimeLocator = InstallationLocator;

export function assertInstallationLease(value: InstallationLeaseIdentity): asserts value is InstallationLease {
  assertIssuedInstallationLease(value);
}

export function fixedLayoutBindings(lease: InstallationLease, targetWorkspace: string): FixedLayoutIntent["bindings"] {
  return readFixedLayoutBindings({ lease, readLocator: () => lease.locator }, targetWorkspace);
}

export function prepareFixedLayoutPublication(lease: InstallationLease, machine: RuntimeAdmission, operation: OfflineMaintenanceOperation,
  input: FixedLayoutIntent, sources: readonly Readonly<{ admission: RuntimeAdmission; closure: StoppedBackupClosure }>[]): Promise<FixedLayoutPublication> {
  return prepareLayoutPublication({ lease, readLocator: () => lease.locator, machine, operation, input, sources });
}

function readLocator(control: string, workspace: string,
  restoreRecovery?: { operationId: string; restoreAdmission: OfflineMaintenanceOperation }): RuntimeLocator {
  const locator = rawLocator(control, workspace);
  assertKnownDefaults(workspace, locator);
  if (locator.generation !== 0) fail("fixed-layout-generation-unsupported");
  if (existsSync(join(control, "journal.json"))) {
    const journal = readStrict(join(control, "journal.json"), JournalSchema);
    if (journal.phase !== "restoring" || restoreRecovery === undefined
      || journal.restore.operationId !== restoreRecovery.operationId || journal.installationId !== locator.installationId
      || canonicalJsonStringify(journal.source) !== canonicalJsonStringify(locator)) fail(`unfinished ${journal.phase} operation; exact offline restore recovery required`);
    assertRestoreHeld(workspace, restoreRecovery.restoreAdmission);
    checkRestoreInput(locator, journal.restore);
  } else if (restoreRecovery !== undefined) fail("restore-recovery-journal-missing");
  const epochs = epochsOf(locator);
  checkMarker(locator.stateRoot, { installationId: locator.installationId, workspace, role: "state", generation: epochs.state });
  checkMarker(locator.artifactRoot, { installationId: locator.installationId, workspace, role: "artifact", generation: epochs.artifact });
  if (existsSync(join(locator.stateRoot, FENCE)) || existsSync(join(locator.artifactRoot, FENCE))) fail("locator points to a fenced source");
  return locator;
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
  try { preflightProfileFormats(join(workspace, CONTROL), workspace, options?.stoppedControlForward === true, options?.recoverAuthorityRestore?.operationId); }
  catch (error) { lifetime.retainSourceClosure(error); throw error; }
  if (lifetime instanceof RuntimeLifetimeLock) initializeInstallationWorkspace({
    lifetime, workspace, options, coldLogoutObservations, readLocator, readMachineRegistry,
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
  if ((mode === "exclusive" || options?.stoppedControlForward === true) && !(lifetime instanceof RuntimeLifetimeLock)) fail("exclusive-root-lifetime-required");
  if (options?.stoppedControlForward === true && mode !== "exclusive") fail("stopped-control-forward-exclusive-required");
  if (lifetime instanceof RuntimeLifetimeLock) {
    if (mode !== "exclusive" && options?.offlineOperation !== undefined) fail("offline-maintenance-exclusive-root-required");
    lifetime.assertAdmissionOperation(options?.offlineOperation, workspace);
    if (options?.offlineOperation !== undefined) assertNoOldBuildRuntimeArtifacts(workspace);
  }
  return workspace;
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

function acquireCustody({ control, workspace, mode, lifetime, options }: LeaseInput) {
  return openLeaseCustody({
    control, workspace, mode, lifetime, options,
  }, () => {
    const resolved = existsSync(join(control, "installation.json"))
      ? readLocator(control, workspace, mode === "exclusive" ? options?.recoverAuthorityRestore : undefined)
      : mode === "exclusive" && options?.defaultPair
        ? adoptInstallation(control, workspace, {
          defaultPair: options.defaultPair, verifyExisting: options.verifyExisting, initializeFresh: options.initializeFresh, machine: options.machine,
        })
        : fail("installation locator missing");
    if (options?.machine === true) readMachineRegistry(control, resolved, options.readonlyControl !== true);
    return resolved;
  });
}

type LeaseCustody = ReturnType<typeof acquireCustody>;
function prepareLeaseMethods({ control, workspace, mode, lifetime, options, coldLogoutObservations }: LeaseInput, custody: LeaseCustody) {
  const { resolvedLocator: locator, assertHeld, retainSourceClosure } = custody;
  function assertCurrentLocator(): void {
    if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-machine-authority-changed");
  }
  const { reads: registryReads, proofInvalidation } = createProfileRegistryProof({
    control, workspace, resolvedLocator: locator, assertHeld, retainSourceClosure, mutate,
    readStoppedRegistry: () => readStoppedRegistry(control, locator, options?.stoppedControlForward === true, assertHeld),
    assertCurrentLocator,
    readMachineRegistry: recoverPublication => readMachineRegistry(control, locator, recoverPublication),
    stoppedControlForward: () => options?.stoppedControlForward === true,
    readonlyControl: () => options?.readonlyControl === true,
  });
  function mutate<T>(callback: (held: PrivateFileLock) => T): T {
    return custody.mutate(callback, proofInvalidation);
  }
  const { withRegistryMutation, ...registryPublication } = createRegistryPublication({
    control, resolvedLocator: locator, mutate, assertCurrentLocator, readCurrentRegistry: () => readMachineRegistry(control, locator),
    assertMutationHeld: held => { assertHeld(); lifetime.assertRuntimeAvailable(); held.assertHeld(); },
  });
  const publishRegistration = createProfileOnboardingFinish({ control, resolvedLocator: locator, assertCurrentLocator,
    openProfilePublicationRead, withRegistryMutation });
  const readRegistry = (recoverPublication?: boolean) => readMachineRegistry(control, locator, recoverPublication);
  const { reclassifyDraft, resumeIncompleteProfileDraft, abortUnpublishedProfile } = createProfileDraftPublication({
    control, resolvedLocator: locator, mode, assertHeld, readRegistry, mutate,
    assertRuntimeAvailable: () => lifetime.assertRuntimeAvailable(),
    assertAbortLocator: () => {
      if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-draft-abort-machine-changed");
    },
  });
  const deleteProfileAccount = createProfileAccountDeletion({ control, resolvedLocator: locator, assertHeld, readRegistry, mutate });
  const logout = createStoppedProfileLogout({ control, workspace, resolvedLocator: locator, lifetime, assertHeld, assertCurrentLocator,
    readLocator, readRegistry, openProfilePublicationRead, coldLogoutObservations, mutate });
  return { registryReads, registryPublication, readRegistry, mutate, reclassifyDraft, resumeIncompleteProfileDraft,
    abortUnpublishedProfile, deleteProfileAccount, logout, publishRegistration };
}

function assembleSharedLease({ control, workspace, mode, lifetime }: LeaseInput, custody: LeaseCustody,
  { registryReads, registryPublication, readRegistry, mutate, reclassifyDraft, resumeIncompleteProfileDraft,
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
    ...createStoppedProfileUpgrade({ control, resolvedLocator: locator, mode, assertHeld, mutate, readRegistry,
      locatorCurrent: () => equalLocator(readLocator(control, workspace), locator) }),
    assertColdPendingLogout: logout.assertColdPendingLogout,
    capturePendingProfileLogout: logout.capturePendingProfileLogout,
    completeStoppedLogout(admission: RuntimeAdmission, input: z.infer<typeof LogoutOperationSchema>, restore: OfflineMaintenanceOperation, source: AuthorityDatabase): void {
      logout.completeStoppedLogout(this, { admission, input, restore, source });
    },
    publishStoppedLogoutSettlement(admission: RuntimeAdmission, expected: z.infer<typeof LogoutOperationSchema>, input: z.infer<typeof LogoutOperationSchema>, restore: OfflineMaintenanceOperation, source: AuthorityDatabase): void {
      logout.publishStoppedLogoutSettlement(this, { admission, expected, input, restore, source });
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
  return openStoppedProfileControlUpgrade({ workspacePath, restore, lifetime, heldLease, readLocator, readMachineRegistry,
    acquireLease: workspace => acquireInstallation(workspace, "exclusive", lifetime, { stoppedControlForward: true, offlineOperation: restore }) });
}
