import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { LogoutOperationSchema, ProfileOperationSchema, SignUpOperationSchema, type ProfileOperation, type ProfileRegistryDocument, type ProfileSelectionChangeReason } from "../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { CanonicalCredentialPublicationSourceSchema, captureCanonicalCredentialStartupLocks } from "../configuration/canonical-credential-store.js";
import { capturePriorPrivateFileLock, readPrivateFile, removeExactPath, type PrivateFileLock } from "../configuration/credential-safe-file.js";
import type { FlatStartCleanIntent } from "../maintenance/flat-start-clean.js";
import type { StoppedBackupClosure } from "../maintenance/profile-inventory.js";
import { fsyncPath } from "../private-path.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import type { StartupLogoutConversion } from "../sqlite/authority-upgrades.js";
import { requireRuntimeAdmission } from "./admission-identity.js";
import type { RuntimeAdmission, StartupRegistrationProof } from "./admission.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock, type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts, assertNoSymlinkComponents, lstatMaybe } from "./process-root.js";
import { inspectFlatOfflineRunMaintenance as inspectFlatCustody } from "./flat-worker-custody.js";
import { fixedLayoutAdmits,readFixedLayoutIntent,type FixedLayoutIntent } from "../maintenance/fixed-layout.js";
import { checkRestoreInput, JournalSchema } from "./installation/authority-restore-evidence.js";
import { createAuthorityRestore } from "./installation/authority-restore-lease.js";
import { fail, privateDirectory, readProfileEvidence, readStrict } from "./installation/control-files.js";
import { fixedLayoutBindings as readFixedLayoutBindings, prepareFixedLayoutPublication as prepareLayoutPublication, type FixedLayoutPublication } from "./installation/fixed-layout-publication.js";
import type { AuthorityRestoreMethods, InstallationLeaseIdentity, InstallationMode } from "./installation/installation-types.js";
import { assertIssuedInstallationLease, assertRestoreHeld, issueInstallationLease, openLeaseCustody } from "./installation/lease-custody.js";
import { epochsOf, equalLocator, rawLocator, type InstallationLocator } from "./installation/locator-records.js";
import {
  assertKnownDefaults, checkMarker, CONTROL, FENCE, type RuntimePair
} from "./installation/root-ownership.js";

import {
  ProfilePublicationSchema, profileOperationInventory, readProfilePublicationSource
} from "./installation/profile-registry-evidence.js";

import { createProfileRegistryProof } from "./installation/profile-registry-proof.js";
import { adoptInstallation, prepareInstallationControl, type AuthorityVerifier, type FreshInitializer } from "./installation/installation-adoption.js";
import { createStoppedProfileLogout, observeColdLogoutLifetime } from "./installation/stopped-profile-logout.js";
import { createStoppedProfileUpgrade } from "./installation/stopped-profile-upgrade.js";
import { createFlatStartClean } from "./installation/flat-start-clean.js";
import { preflightProfileFormats, readStoppedRegistry } from "./installation/profile-control-preflight.js";
import { createMachineRegistry, type ProfilePublicationRead } from "./installation/machine-registry.js";
import { createProfileAccountDeletion, finishAccountDeletion } from "./installation/profile-account-deletion.js";
import { createProfileDraftPublication, prepareIncompleteProfileDraft, prepareUnpublishedDraftAbort } from "./installation/profile-draft.js";
import { assertOnboardingFinishPublicationDocument, createProfileOnboardingFinish } from "./installation/profile-onboarding-finish.js";
import { createRegistryPublication, prepareProfileRegistryPublication, prepareRegistryWrite } from "./installation/registry-publication.js";
import { BROWSER_ROOTS_STAGE } from "./installation/registry-file-witness.js";
import { openStoppedProfileControlUpgrade, type StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
export { requireStoppedControlProfileInventory, type StoppedControlProfileInventory } from "./installation/control-upgrade-inventory.js";
export type { StoppedProfileControlUpgradeAdmission } from "./installation/stopped-control-upgrade.js";
export {
  AUTHORITY_RESTORE_EVENTS, AuthorityRestoreInputSchema, AuthorityRestoreJournalSchema, authorityRestoreStageOf,
  authorityRestoreTransition, readAuthorityRestoreJournal,
  type AuthorityRestoreEvent, type AuthorityRestoreInput, type AuthorityRestoreStage, type AuthorityRestoreTransition,
  type AuthorityRestoreVerifier, type ProfileRestoreContext,
} from "./installation/authority-restore-evidence.js";
export { controlUpgradeReceiptSchema, controlUpgradeStep, type ControlUpgradeEvent, type ControlUpgradePhase } from "./installation/control-upgrade-receipt.js";
export { type AuthorityVerifier, type ExistingAuthorityEvidence, type FreshInitializationWitness, type FreshInitializer } from "./installation/installation-adoption.js";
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
export type InstallationLease = Readonly<{ retainSourceClosure(error: unknown): void; lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock; mode: InstallationMode; locator: RuntimeLocator;
  assertHeld(): void; assertFixedProcessLockRoot(workspaceRoot: string, processLockRoot: string): void;
  beginOfflineMaintenance(): OfflineMaintenanceOperation;
  offlineMaintenanceOperation(): OfflineMaintenanceOperation;
  assertOfflineMaintenance(operation: OfflineMaintenanceOperation): void;
  readProfileRegistry(): ProfileRegistryDocument;
  readProfileOperations(): readonly ProfileOperation[];
  withDashboardRegistryProof<T>(check: () => T): Promise<T>;
  observeDashboardReadCustody(path: string): (() => boolean) | undefined;
  requiresFlatStoreMigration(): boolean;
  flatStoreMigrationPending(): boolean;
  readFlatStartCleanIntent(): FlatStartCleanIntent | undefined;
  prepareFlatStartClean(restore: OfflineMaintenanceOperation, timing: FlatStartCleanIntent["timing"]): void;
  startCleanFlatStore(restore: OfflineMaintenanceOperation, backup: RuntimeAdmission, closure: StoppedBackupClosure): Promise<void>;
  deleteProfileAccount(profileId: string, epoch: number): void;
  abortUnpublishedProfile(operation: z.infer<typeof SignUpOperationSchema>, head?: z.infer<typeof CanonicalCredentialPublicationSourceSchema.shape.head>): boolean;
  reclassifyIncompleteProfile(profile: RuntimeAdmission): void;
  resumeIncompleteProfileDraft(profileId: string, restore: OfflineMaintenanceOperation): boolean;
  assertColdPendingLogout(operation: z.infer<typeof LogoutOperationSchema>): void;
  capturePendingProfileLogout(operation: z.infer<typeof LogoutOperationSchema>): Readonly<{ assertHeld(publication?: ProfilePublicationRead): void }>;
  readStartupProfileIds(): readonly string[];
  captureStoppedProfileUpgrade(profileId: string, purpose: "manual" | "startup" | "layout"): Readonly<{
    assertHeld(): void; logout?: z.infer<typeof LogoutOperationSchema>;
    settleLogout(conversion: StartupLogoutConversion): void;
  }>;
  publishProfileRegistration(operation: z.infer<typeof SignUpOperationSchema>, profile: RuntimeAdmission, proof?: StartupRegistrationProof): void;
  publishProfileRegistry(expected: ProfileRegistryDocument, document: ProfileRegistryDocument, reason?: ProfileSelectionChangeReason): void;
  beginProfileSignUp(fields: Omit<z.infer<typeof SignUpOperationSchema>, "operationId" | "profileId" | "commandId" | "writeId" | "schemaVersion" | "kind" | "phase" | "onboarding" | "credentials">): z.infer<typeof SignUpOperationSchema>;
  publishProfileOperation(operation: ProfileOperation | string): void;
  completeStoppedLogout(admission: RuntimeAdmission, operation: z.infer<typeof LogoutOperationSchema>, restore: OfflineMaintenanceOperation, source: AuthorityDatabase): void;
  publishStoppedLogoutSettlement(admission: RuntimeAdmission, expected: z.infer<typeof LogoutOperationSchema>, next: z.infer<typeof LogoutOperationSchema>, restore: OfflineMaintenanceOperation, source: AuthorityDatabase): void;
  readInstallationContext(): Readonly<{ workspace: string; locator: RuntimeLocator }>;
  release(): void }>;
export type ExclusiveInstallationLease = InstallationLease & AuthorityRestoreMethods;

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
export function acquireInstallation(workspacePath: string, mode: "shared", lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock, options?: { machine?: true; readonlyControl?: true }): InstallationLease;
export function acquireInstallation(workspacePath: string, mode: "exclusive", lifetime: RuntimeLifetimeLock, options?: { offlineOperation?: OfflineMaintenanceOperation; readonlyControl?: true; stoppedControlForward?: true; defaultPair?: RuntimePair; verifyExisting?: AuthorityVerifier; initializeFresh?: FreshInitializer; machine?: true; recoverAuthorityRestore?: { operationId: string; restoreAdmission: OfflineMaintenanceOperation } }): ExclusiveInstallationLease;
export function acquireInstallation(workspacePath: string, mode: "shared" | "exclusive", lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock, options?: { offlineOperation?: OfflineMaintenanceOperation; readonlyControl?: true; stoppedControlForward?: true; defaultPair?: RuntimePair; verifyExisting?: AuthorityVerifier; initializeFresh?: FreshInitializer; machine?: true; recoverAuthorityRestore?: { operationId: string; restoreAdmission: OfflineMaintenanceOperation } }): InstallationLease | ExclusiveInstallationLease {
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
  const coldLogoutObservations = observeColdLogoutLifetime(lifetime);
  if (options?.stoppedControlForward === true) {
    if (options.offlineOperation === undefined || !(lifetime instanceof RuntimeLifetimeLock)) fail("offline-maintenance-exclusive-root-required");
    lifetime.assertOfflineMaintenance(options.offlineOperation, workspace);
  }
  if (options?.recoverAuthorityRestore !== undefined) {
    if (!(lifetime instanceof RuntimeLifetimeLock) || mode !== "exclusive" || options.offlineOperation !== options.recoverAuthorityRestore.restoreAdmission) fail("offline-maintenance-exclusive-root-required");
    lifetime.assertOfflineMaintenance(options.recoverAuthorityRestore.restoreAdmission, workspace);
  }
  try { preflightProfileFormats(join(workspace, CONTROL), workspace, options?.stoppedControlForward === true, options?.recoverAuthorityRestore?.operationId); }
  catch (error) { lifetime.retainSourceClosure(error); throw error; }
  if (lifetime instanceof RuntimeLifetimeLock) lifetime.initializeWorkspace(workspace, () => {
    lifetime.assertStartupWorkspace(workspace);
    const control = join(workspace, CONTROL);
    if (lstatMaybe(control) === undefined) return;
    assertNoSymlinkComponents(control); privateDirectory(control);
    const removals: (() => void)[] = [];
    const controlLock = capturePriorPrivateFileLock(control, ".installation-mutation.lock");
    if (controlLock !== undefined) removals.push(controlLock);
    const installationPath = join(control, "installation.json");
    if (lstatMaybe(installationPath) !== undefined) {
      const priorLocator = rawLocator(control, workspace), machine = join(priorLocator.stateRoot, "machine");
      assertNoSymlinkComponents(machine);
      const marker = lstatMaybe(join(machine, "profile-registry-version.json")) === undefined ? undefined
        : readProfileEvidence(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() }));
      if (marker?.schemaVersion === 10 && !lstatMaybe(join(control, "profile-control-upgrade.json"))) {
        if (lstatMaybe(join(control, "account-deletion.json"))) {
          finishAccountDeletion(control, priorLocator, () => {
            lifetime.assertStartupWorkspace(workspace);
            if (options?.stoppedControlForward === true) {
              if (options.offlineOperation === undefined) fail("offline-maintenance-exclusive-root-required");
              lifetime.assertOfflineMaintenance(options.offlineOperation, workspace);
            }
          }, options?.stoppedControlForward === true);
        }
        const pending = lstatMaybe(join(control, "profile-publication.json")) === undefined ? undefined
          : readProfileEvidence(join(control, "profile-publication.json"), ProfilePublicationSchema);
        if (pending?.kind === "profile") {
          const source = readProfilePublicationSource(control, priorLocator);
          prepareProfileRegistryPublication({ control, resolvedLocator: priorLocator, ...source, intent: pending });
        } else readMachineRegistry(control, priorLocator, false);
        for (const entry of profileOperationInventory(priorLocator.stateRoot)) {
          const operation = readProfileEvidence(join(machine, "operations", `${entry.operationId}.json`), ProfileOperationSchema);
          if (operation.kind !== "logout" || operation.phase === "complete") continue;
          coldLogoutObservations.record(priorLocator, operation, () => lifetime.assertStartupWorkspace(workspace));
        }
        const registered = new Set(readProfilePublicationSource(control, priorLocator).document.profiles.map(row => row.profileId));
        const operating = new Set(profileOperationInventory(priorLocator.stateRoot)
          .map(entry => readProfileEvidence(join(machine, "operations", `${entry.operationId}.json`), ProfileOperationSchema).profileId));
        const publishing = lstatMaybe(join(control, "profile-publication.json")) !== undefined;
        removals.push(...captureCanonicalCredentialStartupLocks(lifetime, workspace, priorLocator.stateRoot, priorLocator.installationId,
          profileId => !publishing && !registered.has(profileId) && !operating.has(profileId)));
      }
      for (const name of [".profile-ops.lock", ".profile-registry.lock"]) {
        if (lstatMaybe(join(machine, name)) === undefined) continue;
        if (!equalLocator(readLocator(control, workspace, options?.recoverAuthorityRestore), priorLocator)) fail("profile-machine-authority-changed");
        const pending = lstatMaybe(join(control, "profile-publication.json")) === undefined ? undefined
          : readStrict(join(control, "profile-publication.json"), ProfilePublicationSchema);
        if (pending?.kind === "onboarding-finish") {
          readProfilePublicationSource(control, priorLocator);
          assertOnboardingFinishPublicationDocument(priorLocator, pending);
        } else if (pending?.kind === "incomplete-profile-draft") {
          readProfilePublicationSource(control, priorLocator);
          prepareIncompleteProfileDraft(control, priorLocator, pending);
        } else if (pending?.kind === "draft-abort") {
          const source = readProfilePublicationSource(control, priorLocator);
          prepareUnpublishedDraftAbort(control, priorLocator, source, pending);
        } else if (pending?.kind === "profile") {
          const source = readProfilePublicationSource(control, priorLocator);
          prepareProfileRegistryPublication({ control, resolvedLocator: priorLocator, ...source, intent: pending });
        } else readMachineRegistry(control, priorLocator, false);
        const remove = capturePriorPrivateFileLock(machine, name);
        if (remove !== undefined) removals.push(remove);
      }
      // Startup custody admits no live browser-registry writer, so its lock is a dead holder's and a remaining stage was never renamed in.
      if (lstatMaybe(machine) !== undefined) {
        const rootsLock = capturePriorPrivateFileLock(machine, ".browser-roots.lock");
        if (rootsLock !== undefined) removals.push(rootsLock);
        for (const name of readdirSync(machine)) if (BROWSER_ROOTS_STAGE.test(name)) {
          const path = join(machine, name), stage = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
          if (stage !== undefined) removals.push(() => { removeExactPath(path, stage.identity, false, "directory-integrity: browser-roots stage changed"); fsyncPath(machine); });
        }
      }
    }
    for (const remove of removals) { lifetime.assertStartupWorkspace(workspace); remove(); }
  });
  lifetime.assertWorkspace(workspace);
  if (mode === "exclusive") {
    if (!(lifetime instanceof RuntimeLifetimeLock)) fail("exclusive-root-lifetime-required");
    lifetime.assertExclusiveWorkspace(workspace);
  }
  const control = join(workspace, CONTROL);
  prepareInstallationControl(control, workspace, mode, options);
  const custody = openLeaseCustody({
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
  const { resolvedLocator: locator, publicLocator, assertHeld, assertLocalRestoreHeld, retainSourceClosure } = custody;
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
  const shared = Object.freeze({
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
      publishRegistration(operation, scope => requireRuntimeAdmission(profile, scope).readProfileRegistration(this, operation, scope, proof));
    },

    readInstallationContext: custody.readInstallationContext,
    release: custody.release,
  });
  if (mode === "shared") return issueInstallationLease(shared);
  const exclusive: ExclusiveInstallationLease = Object.freeze({
    ...shared,
    ...createAuthorityRestore({
      control, workspace, resolvedLocator: locator, assertHeld, assertRestoreHeld: assertLocalRestoreHeld, mutate,
      recovers: restore => options?.recoverAuthorityRestore?.restoreAdmission === restore,
      readRegistry: () => readMachineRegistry(control, locator, false),
      publishInvalidatedRegistry: (before, next) => prepareRegistryWrite(locator, before, next, "profile-authority-restored")(),
    }),
  });
  return issueInstallationLease(exclusive);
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
