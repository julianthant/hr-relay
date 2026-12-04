import { assertMaintenanceCustodyAvailable } from "../maintenance/custody-availability.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { dirname,join,resolve } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../../../models/config/schema.js";
import { LogoutOperationSchema, ProfileDatabaseBindingSchema, ProfileOperationSchema, SignUpOperationSchema, type ProfileRegistryRow, type ProfileOperation, type ProfileRegistryDocument, type ProfileSelectionChangeReason } from "../../../models/profiles/profile.js";
import { CanonicalCredentialPublicationSourceSchema, captureCanonicalCredentialStartupLocks, publishStoppedCanonicalCredentials, type CanonicalCredentialConversionPlan } from "../configuration/canonical-credential-store.js";
import { capturePriorPrivateFileLock, readPrivateFile, removeExactPath, type PrivateFileLock } from "../configuration/credential-safe-file.js";
import { type FlatStartCleanIntent } from "../maintenance/flat-start-clean.js";
import type { StoppedBackupClosure } from "../maintenance/profile-inventory.js";
import { createPrivateDirectory, fsyncPath, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure,retainUnprovedSourceOwners } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import type { StartupLogoutConversion } from "../sqlite/authority-upgrades.js";
import { inspectAuthorityBackupReadOnly,openAuthorityBackupSourceReadOnly } from "../sqlite/backup-inspection.js";
import { AuthorityBackupService,verifyBackupManifestAtPath } from "../sqlite/backup-service.js";
import { assertCanonicalProfileBinding,readProfileDatabaseBinding } from "../sqlite/profile-local-databases.js";
import { AuthorityBackupManifestSchema } from "../sqlite/recovery-contracts.js";
import { OPENABLE_AUTHORITY_SCHEMA_VERSIONS, isOpenableAuthoritySchemaVersion, type OpenableAuthoritySchemaVersion } from "../../../models/config/authority-schema-versions.js";
import { requireRuntimeAdmission } from "./admission-identity.js";
import type { RuntimeAdmission, StartupRegistrationProof } from "./admission.js";
import { RuntimeLifetimeLock,WorkerRuntimeLifetimeLock,type OfflineMaintenanceOperation } from "./lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts,assertNoSymlinkComponents,lstatMaybe } from "./process-root.js";
import { inspectFlatOfflineRunMaintenance as inspectFlatCustody } from "./flat-worker-custody.js";

import { systemClock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { BrowserRootsSchema,parseStoppedBrowserRootUpgradeSource,type BrowserRootsDocument,type StoppedBrowserRootsDocument } from "../browser-root-contract.js";
import type { BrowserProfileProbeFactory } from "../browser-roots.js";
import { readStoppedCredentialConversion,releaseStoppedCredentialConversion,type StoppedCredentialErasureHeadSchema as CredentialErasureHeadSchema,type StoppedCredentialKeyWitnessSchema as CredentialKeyWitnessSchema,type StoppedDuoContinuityRow as DuoContinuityRow,type StoppedControlCredentialAttestation } from "../configuration/credential-conversion.js";
import { captureCanonicalProfileBinding } from "../sqlite/profile-local-databases.js";
import { createReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";

import { fixedLayoutAdmits,readFixedLayoutIntent,type FixedLayoutIntent } from "../maintenance/fixed-layout.js";
import { checkRestoreInput, JournalSchema } from "./installation/authority-restore-evidence.js";
import { createAuthorityRestore } from "./installation/authority-restore-lease.js";
import { fail, privateDirectory, readProfileEvidence, readStrict } from "./installation/control-files.js";
import { fixedLayoutBindings as readFixedLayoutBindings, prepareFixedLayoutPublication as prepareLayoutPublication, type FixedLayoutPublication } from "./installation/fixed-layout-publication.js";
import type { AuthorityRestoreMethods, InstallationLeaseIdentity, InstallationMode } from "./installation/installation-types.js";
import { assertIssuedInstallationLease, assertRestoreHeld, issueInstallationLease, openLeaseCustody, withInstallationControl } from "./installation/lease-custody.js";
import { epochsOf, equalLocator, rawLocator, type InstallationLocator } from "./installation/locator-records.js";
import {
  assertKnownDefaults, checkMarker, CONTROL, FENCE, type RuntimePair
} from "./installation/root-ownership.js";

import {
  StoppedProfileContinuitySchema, StoppedProfileRegistryDocumentSchema
} from "./installation/profile-control-formats.js";
import {
  ProfilePublicationSchema, profileOperationInventory, readProfilePublicationSource
} from "./installation/profile-registry-evidence.js";

import { controlUpgradeBackupFiles, controlUpgradeFile, createRetainedControlEvidence, sameControlUpgradeFile } from "./installation/control-upgrade-files.js";
import {
  assertControlUpgradeReceiptCapacity, ControlUpgradeCommonSchema, ControlUpgradeReceiptSchema, controlUpgradeRuns, controlUpgradeStep,
  readControlUpgradeReceipt, StoppedControlUpgradeReceiptSchema, writeControlUpgradeReceipt,
  type StoppedControlUpgradeReceipt,
} from "./installation/control-upgrade-receipt.js";
import {
  convertedProfileControl, convertedProfileRegistry, priorControlUpgradeEvidence, publishedBrowserJson, validateStoppedControlUpgrade
} from "./installation/control-upgrade-source.js";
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

export interface StoppedProfileControlUpgradeAdmission {
  readonly installationId: string;
  machineControlCurrent(): boolean;
  upgradeIntentPresent(): boolean;
  prepareBrowserInventory(plan: boolean, createProbe: BrowserProfileProbeFactory): Promise<void>;
  registeredProfileIds(): readonly string[];
  profileInventory(profileId: string): StoppedControlProfileInventory;
  recordProfileInventory(claim: StoppedControlProfileInventory, proof: StoppedControlCredentialAttestation): void;
  run(plan: boolean): Promise<Readonly<{ state: "current" | "planned" | "upgraded"; runtimeAccess: "onboarding-incomplete" | "unchanged"; profileCount: number; receiptId?: string }>>;
  release(): void;
}

export interface StoppedControlProfileInventory { readonly profileId: string }

const stoppedControlInventories = new WeakMap<StoppedControlProfileInventory, Readonly<{
  binding: z.infer<typeof ProfileDatabaseBindingSchema>; stateRoot: string; artifactRoot: string; machineRoot: string; locator: RuntimeLocator;
  schemaVersion: OpenableAuthoritySchemaVersion; conversionOperationId: string; backupDirectory: string;
  pendingPlan(): CanonicalCredentialConversionPlan | undefined;
  assertCanonicalConversion(operationId: string, digest: string): void;
  assertCanonicalPublication(operationId: string, digest: string): void;
  readonly lifetime: RuntimeLifetimeLock;
  readonly sessionGeneration: number;
  browserPlan(): StoppedBrowserRootsDocument | undefined;
  publishBrowserPlan(expected: StoppedBrowserRootsDocument, document: StoppedBrowserRootsDocument): void;
  assertHeld(): void; revalidateSource(): void; retainSourceClosure(error: unknown): void; readInstallationContext(): ReturnType<InstallationLease["readInstallationContext"]>;
} & ({ credentialFormat: "legacy"; key: z.infer<typeof CredentialKeyWitnessSchema>; head: z.infer<typeof CredentialErasureHeadSchema>; duo: DuoContinuityRow }
  | { credentialFormat: "canonical" })>>();

export function requireStoppedControlProfileInventory(value: StoppedControlProfileInventory) {
  const issued = stoppedControlInventories.get(value);
  if (issued === undefined) fail("profile-control-upgrade-inventory-unissued");
  issued.assertHeld();
  return issued;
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
  if (!(lifetime instanceof RuntimeLifetimeLock)) fail("runtime-lifetime-required");
  lifetime.assertHeld();
  const workspace = realpathSync(workspacePath);
  if (resolve(workspacePath) !== workspace) fail("profile-control-upgrade-workspace-invalid");
  assertRestoreHeld(workspace, restore);
  lifetime.assertOfflineMaintenance(restore, workspace);
  const ownsLease = heldLease === undefined;
  if (heldLease !== undefined) {
    assertInstallationLease(heldLease);
    if (heldLease.lifetime !== lifetime) fail("runtime-lifetime-mismatch");
    if (heldLease.mode !== "exclusive") fail("profile-control-upgrade-runtime-active");
    const heldContext = heldLease.readInstallationContext();
    if (realpathSync(heldContext.workspace) !== workspace) fail("profile-control-upgrade-workspace-invalid");
  }
  const lease = heldLease ?? acquireInstallation(workspace, "exclusive", lifetime, { stoppedControlForward: true, offlineOperation: restore }), locator = lease.locator, control = join(workspace, CONTROL);
  const markerPath = join(locator.stateRoot, "machine", "profile-registry-version.json"), controlPath = join(control, "profile-registry.json");
  const intentPath = join(control, "profile-control-upgrade.json"), backupDirectory = join(control, "profile-control-upgrades");
  try {
    const marker = readProfileEvidence(markerPath, z.strictObject({ schemaVersion: z.number().int() }));
    if (marker.schemaVersion !== 10 || lstatMaybe(intentPath)) assertMaintenanceCustodyAvailable("schema-upgrade");
  } catch (error) {
    if (ownsLease) {
      try { restore.release(); lease.release(); }
      catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission: lease, restore }); }
    }
    throw error;
  }
  const conversionOperationId = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath).operationId : randomUUID();
  const inventoryClaims = new Map<string, StoppedControlProfileInventory>();
  const inventorySnapshots = new Set<Readonly<{ dispose(): void }>>();
  const bindingProofs = new Map<string, ReturnType<typeof captureCanonicalProfileBinding>>();
  const assertBinding: typeof assertCanonicalProfileBinding = (path, expected) => {
    const key = canonicalJsonStringify([path, expected]);
    let proof = bindingProofs.get(key);
    if (proof === undefined) {
      proof = captureCanonicalProfileBinding(path, expected);
      inventorySnapshots.add(proof); bindingProofs.set(key, proof);
    }
    proof.assertUnchanged();
  };
  const controlEvidence = (prior: z.infer<typeof StoppedProfileContinuitySchema>, document?: z.infer<typeof StoppedProfileRegistryDocumentSchema>,
    plans?: readonly { profileId: string; plan: CanonicalCredentialConversionPlan }[], browsers?: StoppedBrowserRootsDocument) =>
    priorControlUpgradeEvidence({ resolvedLocator: locator, prior, document, plans, browsers, assertBinding });
  const retainedEvidence = createRetainedControlEvidence(backupDirectory, locator);
  const readRetained = retainedEvidence.read;
  const validateControl = (receipt: StoppedControlUpgradeReceipt) => validateStoppedControlUpgrade(control, locator, receipt, { readRetained, assertBinding });
  const issuedInventoryClaims = new Set<StoppedControlProfileInventory>();
  const inventoryProofs = new Map<string, { claim: StoppedControlProfileInventory; proof: StoppedControlCredentialAttestation }>();
  const publicationProofs = (profiles: readonly ProfileRegistryRow[]): (() => void)[] => profiles.map(profile => {
    const entry = inventoryProofs.get(profile.profileId);
    if (entry === undefined) fail("profile-control-upgrade-inventory-required");
    const inventory = readStoppedCredentialConversion(entry.proof, entry.claim);
    return () => { inventory.revalidate(); };
  });
  function held(): void {
    lease.assertHeld(); assertRestoreHeld(workspace, restore);
    lifetime.assertOfflineMaintenance(restore, workspace);
    if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-control-upgrade-locator-changed");
    if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-control-upgrade-publication-pending");
  }
  const registryPath = join(locator.stateRoot, "machine", "profiles.json");
  function finish(receipt: StoppedControlUpgradeReceipt, afterPublication: readonly (() => void)[]): void {
    held();
    retainedEvidence.invalidate();
    const stages = validateControl(receipt);
    const prefix = join(backupDirectory, receipt.operationId);
    if (!controlUpgradeRuns(receipt, "finish")) fail("profile-control-upgrade-verified-backup-required");
    const browserPath = join(locator.stateRoot, "machine", "browser-roots.json"), browserStage = `${prefix}.browser.stage`;
    if (lstatMaybe(browserStage)) { renameSync(browserStage, browserPath); fsyncPath(dirname(browserPath)); fsyncPath(backupDirectory); }
    if (!sameControlUpgradeFile(browserPath, receipt.browserStage)) fail("profile-control-upgrade-browser-readback");
    for (const [path, stage] of stages) {
      if (lstatMaybe(stage)) renameSync(stage, path);
      fsyncPath(dirname(path)); fsyncPath(backupDirectory);
    }
    for (const [path, , , after] of stages) if (!sameControlUpgradeFile(path, after)) fail("profile-control-upgrade-readback-failed");
    if (controlEvidence(receipt.prior, receipt.priorDocument, receipt.credentials, receipt.browsers) !== receipt.sourceEvidence) fail("profile-control-upgrade-source-changed");
    for (const revalidate of afterPublication) revalidate();
    if (lstatMaybe(`${prefix}.receipt.json`)) {
      if (canonicalJsonStringify(readControlUpgradeReceipt(`${prefix}.receipt.json`)) !== canonicalJsonStringify(receipt)) fail("profile-control-upgrade-receipt-changed");
    } else writeControlUpgradeReceipt(`${prefix}.receipt.json`, receipt);
    unlinkSync(intentPath); fsyncPath(control);
    readMachineRegistry(control, locator, false);
    held();
  }
  return Object.freeze({ installationId: locator.installationId,
    async prepareBrowserInventory(plan: boolean, createProbe: BrowserProfileProbeFactory): Promise<void> {
      held();
      if (this.machineControlCurrent() && !this.upgradeIntentPresent()) return;
      assertMaintenanceCustodyAvailable("schema-upgrade");
      const pending = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath) : undefined;
      if (pending !== undefined) {
        if (plan) fail("profile-control-upgrade-recovery-required");
        validateControl(pending);
        if (!controlUpgradeRuns(pending, "plan-browsers") || pending.browserStageDigest !== undefined) return;
      }
      const prior = pending?.prior ?? readProfileEvidence(controlPath, StoppedProfileContinuitySchema);
      const priorDocument = pending?.priorDocument ?? readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema);
      const sourceEvidence = controlEvidence(prior, priorDocument, pending?.credentials, pending?.browsers);
      const claims = priorDocument.profiles.map(profile => this.profileInventory(profile.profileId));
      const { assertStoppedCredentialSourceFormat } = await import("../configuration/credential-conversion.js");
      const { RuntimeAdmission } = await import("./admission.js");
      const admissions = claims.map(claim => RuntimeAdmission.forStoppedControlInventory(claim));
      let primary: { error: unknown } | undefined;
      try {
        for (const [index, claim] of claims.entries()) {
          const admission = admissions[index]; if (admission === undefined) fail("profile-control-upgrade-inventory-required");
          assertStoppedCredentialSourceFormat(admission, claim);
        }
        if (!plan) {
          const { planStoppedBrowserRoots, probeStoppedControlBrowserRoots } = await import("../browser-roots.js");
          if (pending === undefined) {
            let browsers: BrowserRootsDocument = BrowserRootsSchema.parse({ schemaVersion: 3, installationId: locator.installationId, revision: 0, nextHandle: 1, nextGeneration: 1, roots: [] });
            for (const [index, claim] of claims.entries()) {
              const admission = admissions[index]; if (admission === undefined) fail("profile-control-upgrade-inventory-required");
              const planned = planStoppedBrowserRoots(admission, claim, browsers.nextGeneration, browsers.nextHandle, systemClock);
              browsers = BrowserRootsSchema.parse({ ...browsers, nextHandle: planned.nextHandle, nextGeneration: planned.nextGeneration, roots: [...browsers.roots, ...planned.roots] });
            }
            const document = convertedProfileRegistry(locator, priorDocument), current = convertedProfileControl(locator, prior, document), operationId = conversionOperationId;
            withInstallationControl(control, () => {
              held();
              if (lstatMaybe(intentPath) || controlEvidence(prior, priorDocument) !== sourceEvidence) fail("profile-control-upgrade-source-changed");
              const retained = lstatMaybe(backupDirectory) ? readdirSync(backupDirectory).sort().map(readRetained) : [];
              ControlUpgradeCommonSchema.shape.retained.parse(retained);
              ControlUpgradeCommonSchema.shape.sourceEvidence.parse(sourceEvidence);
              assertControlUpgradeReceiptCapacity({ schemaVersion: 3, operationId, installationId: locator.installationId,
                phase: "preparing", credentials: [], backups: [], browsers, prior, current, priorDocument, document, retained, sourceEvidence }, 12 * 256);
              if (!lstatMaybe(backupDirectory)) { createPrivateDirectory(backupDirectory, { mode: 0o700 }); fsyncPath(control); }
              privateDirectory(backupDirectory);
              const prefix = join(backupDirectory, operationId), originals = [registryPath, controlPath, markerPath].map(path => {
                const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 }); if (file === undefined) fail("profile-control-upgrade-evidence-missing"); return file;
              });
              const before = [controlUpgradeFile(registryPath), controlUpgradeFile(controlPath), controlUpgradeFile(markerPath)] as const;
              for (const [index, role] of ["registry", "control", "marker"].entries()) {
                const file = originals[index]; if (file === undefined) fail("profile-control-upgrade-evidence-missing");
                writePrivateStage(`${prefix}.${role}.before.json`, file.bytes);
                if (controlUpgradeFile(`${prefix}.${role}.before.json`).digest !== before[index]?.digest) fail("profile-control-upgrade-backup-diverged");
              }
              writePrivateStage(`${prefix}.registry.stage`, Buffer.from(JSON.stringify(document)));
              writePrivateStage(`${prefix}.control.stage`, Buffer.from(JSON.stringify(current)));
              writePrivateStage(`${prefix}.marker.stage`, Buffer.from(JSON.stringify({ schemaVersion: 10 })));
              fsyncPath(backupDirectory);
              const receipt = ControlUpgradeReceiptSchema.parse({ schemaVersion: 3, operationId, installationId: locator.installationId,
                phase: "preparing", credentials: [], backups: [], browsers, prior, current, priorDocument, document, retained,
                priorRegistry: before[0], priorControl: before[1], priorMarker: before[2],
                registryBackup: controlUpgradeFile(`${prefix}.registry.before.json`), controlBackup: controlUpgradeFile(`${prefix}.control.before.json`), markerBackup: controlUpgradeFile(`${prefix}.marker.before.json`),
                registryStage: controlUpgradeFile(`${prefix}.registry.stage`), controlStage: controlUpgradeFile(`${prefix}.control.stage`), markerStage: controlUpgradeFile(`${prefix}.marker.stage`), sourceEvidence });
              writeControlUpgradeReceipt(intentPath, receipt); validateControl(receipt);
            });
          }
          for (const [index, claim] of claims.entries()) {
            const admission = admissions[index]; if (admission === undefined) fail("profile-control-upgrade-inventory-required");
            const config = ConfigSchema.shape.browser.parse(undefined), timeouts = ConfigSchema.shape.timeouts.parse(undefined);
            await probeStoppedControlBrowserRoots(admission, claim, createProbe({ clock: systemClock, closeProofMs: config.closeProofMs,
              launchTimeoutMs: timeouts.sessionAcquireMs, signal: new AbortController().signal }));
          }
        }
      } catch (error) { primary = { error }; }
      if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) { lease.retainSourceClosure(primary.error); retainUnprovedSourceOwners(primary.error, { admission: { lease, admissions }, restore }); throw primary.error; }
      for (const admission of admissions) {
        try { admission.release(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission: { lease, admissions }, restore }); }
      }
      if (primary !== undefined) throw primary.error;
    },
    machineControlCurrent(): boolean {
      held();
      const observedMarker = readProfileEvidence(markerPath, z.strictObject({ schemaVersion: z.number().int() }));
      if (![2, 3, 4, 5, 6, 7, 8, 9, 10].includes(observedMarker.schemaVersion)) fail("profile-control-upgrade-pending-conversion-unsupported");
      return observedMarker.schemaVersion === 10;
    },
    upgradeIntentPresent(): boolean {
      held();
      return lstatMaybe(intentPath) !== undefined;
    },
    registeredProfileIds(): readonly string[] {
      held();
      if (this.machineControlCurrent() && !this.upgradeIntentPresent()) return readMachineRegistry(control, locator, false).profiles.map((row) => row.profileId);
      return (lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath).priorDocument : readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema)).profiles.map(row => row.profileId);
    },
    profileInventory(profileId: string): StoppedControlProfileInventory {
      held();
      const existing = inventoryClaims.get(profileId);
      if (existing !== undefined) {
        const source = requireStoppedControlProfileInventory(existing); source.assertHeld();
        const issued = Object.freeze({ profileId: existing.profileId });
        stoppedControlInventories.set(issued, source); issuedInventoryClaims.add(issued);
        return issued;
      }
      const pending = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath) : undefined;
      const prior = pending?.prior ?? readProfileEvidence(controlPath, StoppedProfileContinuitySchema);
      if (pending === undefined) readProfileEvidence(markerPath, z.strictObject({ schemaVersion: z.literal(prior.schemaVersion + 1) }));
      else if ((!sameControlUpgradeFile(registryPath, pending.priorRegistry) && !sameControlUpgradeFile(registryPath, pending.registryStage))
        || (!sameControlUpgradeFile(controlPath, pending.priorControl) && !sameControlUpgradeFile(controlPath, pending.controlStage))
        || (!sameControlUpgradeFile(markerPath, pending.priorMarker) && !sameControlUpgradeFile(markerPath, pending.markerStage))) fail("profile-control-upgrade-publication-uncertain");
      if (!(pending?.priorDocument ?? readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema)).profiles.some(row => row.profileId === z.uuid().parse(profileId))) fail("profile-control-upgrade-profile-unavailable");
      const priorDocument = pending?.priorDocument ?? readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema);
      const evidence = controlEvidence(prior, priorDocument, pending?.credentials, pending?.browsers), controlIdentity = controlUpgradeFile(controlPath), markerIdentity = controlUpgradeFile(markerPath);
      const snapshot = createReadonlyAuthoritySnapshot(join(locator.stateRoot, "profiles", profileId, "state.db"));
      inventorySnapshots.add(snapshot);
      const revalidateSource = () => {
        held(); snapshot.assertUnchanged();
        if (controlEvidence(prior, priorDocument, lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath).credentials : undefined, lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath).browsers : undefined) !== evidence) fail("profile-control-upgrade-inventory-source-changed");
      };
      const assertHeld = () => {
        held(); snapshot.assertUnchanged();
        if (lstatMaybe(intentPath)) {
          const receipt = readControlUpgradeReceipt(intentPath);
          if (receipt.operationId !== conversionOperationId) fail("profile-control-upgrade-inventory-expired");
          validateControl(receipt);
          if (receipt.sourceEvidence !== evidence) fail("profile-control-upgrade-inventory-source-changed");
        } else {
          if (!sameControlUpgradeFile(controlPath, controlIdentity) || !sameControlUpgradeFile(markerPath, markerIdentity)) fail("profile-control-upgrade-inventory-expired");
          if (controlEvidence(prior, priorDocument) !== evidence) fail("profile-control-upgrade-inventory-source-changed");
        }
      };
      const binding = ProfileDatabaseBindingSchema.parse({ installationId: locator.installationId, profileId });
      const databaseBinding = readProfileDatabaseBinding(join(locator.stateRoot, "profiles", profileId, "state.db"));
      if (databaseBinding.state !== "bound" || !isOpenableAuthoritySchemaVersion(databaseBinding.schemaVersion)
        || canonicalJsonStringify(databaseBinding.binding) !== canonicalJsonStringify(binding)) fail("profile-control-upgrade-database-schema-unsupported");
      const schemaVersion = z.literal(OPENABLE_AUTHORITY_SCHEMA_VERSIONS).parse(databaseBinding.schemaVersion);
      const pendingPlan = () => {
        held();
        const receipt = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath) : undefined;
        if (receipt !== undefined && receipt.operationId !== conversionOperationId) fail("profile-control-upgrade-inventory-expired");
        return receipt?.credentials.find(row => row.profileId === profileId)?.plan;
      };
      const assertCanonicalConversion = (operationId: string, digest: string) => {
        held(); snapshot.assertUnchanged();
        const plan = pendingPlan();
        if (plan === undefined || operationId !== conversionOperationId || plan.operation.operationId !== operationId || plan.digest !== digest) fail("profile-control-upgrade-conversion-owner-mismatch");
      };
      const assertCanonicalPublication = (operationId: string, digest: string) => {
        assertCanonicalConversion(operationId, digest);
        const receipt = readControlUpgradeReceipt(intentPath);
        if (!controlUpgradeRuns(receipt, "publish-credentials") || receipt.backups.length !== receipt.document.profiles.length) fail("profile-control-upgrade-verified-backup-required");
      };
      const stateRoot = join(locator.stateRoot, "profiles", profileId), issued = Object.freeze({ profileId });
      const credential = prior.schemaVersion === 5 || prior.schemaVersion === 6 ? undefined : prior.erasures.find(row => row.profileId === profileId);
      if (prior.schemaVersion !== 5 && prior.schemaVersion !== 6 && credential?.credentialKey === undefined) fail("profile-control-upgrade-credential-conversion-required");
      const credentialSource = prior.schemaVersion === 5 || prior.schemaVersion === 6 ? { credentialFormat: "canonical" as const }
        : { credentialFormat: "legacy" as const, key: credential?.credentialKey ?? fail("profile-control-upgrade-credential-conversion-required"),
          head: credential?.head ?? fail("profile-control-upgrade-credential-conversion-required"),
          duo: prior.schemaVersion === 1 ? { state: "never-initialized" as const, profileId, revision: 0 as const }
            : prior.duo.find(row => row.profileId === profileId) ?? fail("duo-profile-membership-mismatch") };
      stoppedControlInventories.set(issued, Object.freeze({ binding: Object.freeze(binding), stateRoot, artifactRoot: join(stateRoot, "artifacts"), machineRoot: locator.stateRoot,
        ...credentialSource, lifetime, sessionGeneration: priorDocument.sessionGeneration,
        browserPlan() { assertHeld(); return lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath).browsers : undefined; },
        publishBrowserPlan(expected, document) {
          withInstallationControl(control, () => {
            assertHeld();
            const receipt = readControlUpgradeReceipt(intentPath);
            if (!controlUpgradeRuns(receipt, "plan-browsers") || receipt.browserStageDigest !== undefined || canonicalJsonStringify(receipt.browsers) !== canonicalJsonStringify(expected)) fail("profile-control-upgrade-browser-plan-changed");
            const next = parseStoppedBrowserRootUpgradeSource(document);
            if (next.schemaVersion !== expected.schemaVersion || next.installationId !== locator.installationId || next.revision !== expected.revision + 1
              || next.nextGeneration !== expected.nextGeneration || next.roots.length !== expected.roots.length) fail("profile-control-upgrade-browser-plan-changed");
            writeControlUpgradeReceipt(intentPath, StoppedControlUpgradeReceiptSchema.parse({ ...receipt, browsers: next }));
            if (canonicalJsonStringify(readControlUpgradeReceipt(intentPath).browsers) !== canonicalJsonStringify(next)) fail("profile-control-upgrade-browser-plan-readback");
          });
        },
        schemaVersion, conversionOperationId, backupDirectory: join(backupDirectory, `${conversionOperationId}.${profileId}.authority`), pendingPlan, assertCanonicalConversion, assertCanonicalPublication, locator: Object.freeze({ ...locator }), assertHeld, revalidateSource,
        retainSourceClosure: error => lease.retainSourceClosure(error), readInstallationContext: () => { assertHeld(); return lease.readInstallationContext(); } }));
      assertHeld(); issuedInventoryClaims.add(issued); inventoryClaims.set(profileId, issued);
      return issued;
    },
    recordProfileInventory(claim: StoppedControlProfileInventory, proof: StoppedControlCredentialAttestation): void {
      held();
      if (!issuedInventoryClaims.has(claim) || inventoryProofs.has(claim.profileId)) fail("profile-control-upgrade-attestation-owner-mismatch");
      readStoppedCredentialConversion(proof, claim);
      inventoryProofs.set(claim.profileId, { claim, proof });
    },
    async run(plan: boolean) {
      try {
      const prepared = withInstallationControl(control, () => {
        held();
        const current = this.machineControlCurrent(), hasIntent = this.upgradeIntentPresent();
        if (!current || hasIntent) assertMaintenanceCustodyAvailable("schema-upgrade");
        const pending = hasIntent ? readControlUpgradeReceipt(intentPath) : undefined;
        const priorDocument = pending?.priorDocument ?? (current ? undefined : readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema));
        const profiles = (priorDocument ?? readMachineRegistry(control, locator, false)).profiles;
        const runtimeAccess = profiles.some(row => row.registration.onboardingCompletion === undefined)
          ? "onboarding-incomplete" as const : "unchanged" as const;
        if (priorDocument === undefined) return { state: "current" as const, runtimeAccess, profileCount: profiles.length };
        if (pending === undefined) {
          controlEvidence(readProfileEvidence(controlPath, StoppedProfileContinuitySchema), priorDocument);
          if (plan) return { state: "planned" as const, runtimeAccess, profileCount: profiles.length };
          fail("profile-control-upgrade-browser-preparation-required");
        }
        if (plan) fail("profile-control-upgrade-recovery-required");
        publicationProofs(pending.document.profiles);
        validateControl(pending);
        if (!controlUpgradeRuns(pending, "stage-browsers")) return { receipt: pending, runtimeAccess };
        const { browserStageDigest, ...before } = pending;
        const credentials = pending.document.profiles.flatMap(profile => {
          const entry = inventoryProofs.get(profile.profileId); if (entry === undefined) fail("profile-control-upgrade-inventory-required");
          const inventory = readStoppedCredentialConversion(entry.proof, entry.claim);
          return inventory.plan === undefined ? [] : [{ profileId: profile.profileId, plan: inventory.plan }];
        });
        const backups = pending.document.profiles.map(profile => ({ profileId: profile.profileId, directory: `${pending.operationId}.${profile.profileId}.authority` }));
        // Reserve the fixed stage witness and each bounded 64 KB backup manifest before effects.
        const backingUp = { ...before, phase: "backing-up" as const, credentials, backups };
        assertControlUpgradeReceiptCapacity(backingUp, 256 + backups.length * 64_128);
        const stage = join(backupDirectory, `${pending.operationId}.browser.stage`), bytes = Buffer.from(publishedBrowserJson(pending.browsers));
        const digest = createHash("sha256").update(bytes).digest("hex");
        // Bind the bytes while preparing so replay can recognize a stage written before the phase advances.
        if (browserStageDigest === undefined) writeControlUpgradeReceipt(intentPath, { ...pending, browserStageDigest: digest });
        if (browserStageDigest === undefined || !lstatMaybe(stage)) writePrivateStage(stage, bytes);
        else fsyncPath(stage);
        fsyncPath(backupDirectory);
        const browserStage = controlUpgradeFile(stage);
        if (browserStage.digest !== digest) fail("profile-control-upgrade-browser-stage-changed");
        const receipt = StoppedControlUpgradeReceiptSchema.parse({ ...backingUp, browserStage });
        validateControl(receipt); writeControlUpgradeReceipt(intentPath, receipt);
        return { receipt, runtimeAccess };
      });
      if (prepared.receipt === undefined) return prepared;
      let receipt = prepared.receipt;
      for (const row of receipt.backups) {
        const entry = inventoryProofs.get(row.profileId);
        if (entry === undefined) fail("profile-control-upgrade-inventory-required");
        const inventory = readStoppedCredentialConversion(entry.proof, entry.claim), admission = inventory.admission;
        inventory.revalidate();
        const sourceInfo = requireStoppedControlProfileInventory(entry.claim), databasePath = join(sourceInfo.stateRoot, "state.db");
        const before = inspectAuthorityBackupReadOnly(admission, databasePath, sourceInfo.schemaVersion);
        const directory = join(backupDirectory, row.directory);
        let manifest = row.verifiedBackup?.manifest;
        if (manifest === undefined) {
          if (lstatMaybe(directory) !== undefined && readdirSync(directory).length !== 0) {
            const names = readdirSync(directory);
            const manifests = names.filter(name => /^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite\.manifest\.json$/u.test(name));
            const name = manifests[0];
            if (manifests.length !== 1 || name === undefined) fail("profile-control-upgrade-backup-recovery-required");
            manifest = readProfileEvidence(join(directory, name), AuthorityBackupManifestSchema);
            if (name !== `${manifest.backupFileName}.manifest.json`) fail("profile-control-upgrade-backup-recovery-required");
            controlUpgradeBackupFiles(directory, manifest, "profile-control-upgrade-backup-recovery-required");
          } else {
            const source = openAuthorityBackupSourceReadOnly(admission, databasePath, 250, sourceInfo.schemaVersion);
            let primary: { error: unknown } | undefined;
            try {
              const report = await new AuthorityBackupService(admission, source, { directory }).request({ trigger: "schema-migration", requiredGeneration: before.authorityGeneration });
              manifest = AuthorityBackupManifestSchema.parse(report.manifests[0]);
            } catch (error) { primary = { error }; }
            if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) {
              admission.retainSourceClosure(primary.error); retainUnprovedSourceOwners(primary.error, { admission: { admission, source }, restore }); throw primary.error;
            }
            try { source.close(); }
            catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission: { admission, source }, restore }); }
            if (primary !== undefined) throw primary.error;
          }
        }
        if (manifest === undefined) fail("profile-control-upgrade-backup-recovery-required");
        const verified = await verifyBackupManifestAtPath(admission, join(directory, `${manifest.backupFileName}.manifest.json`));
        const copy = admission.verifiedReadOnlyCopy(verified.backupPath, manifest.sha256);
        try {
          const observed = inspectAuthorityBackupReadOnly(copy, verified.backupPath, sourceInfo.schemaVersion);
          if (observed.installationId !== sourceInfo.binding.installationId || observed.profileId !== sourceInfo.binding.profileId
            || observed.schemaVersion !== before.schemaVersion || observed.authorityGeneration !== before.authorityGeneration
            || observed.authorityContentFingerprint !== before.authorityContentFingerprint) fail("profile-control-upgrade-backup-source-mismatch");
        } finally { copy.release(); }
        inventory.revalidate();
        const verifiedBackup = { manifest: AuthorityBackupManifestSchema.parse(manifest), manifestSha256: controlUpgradeFile(verified.manifestPath, 64_000).digest };
        receipt = StoppedControlUpgradeReceiptSchema.parse({ ...receipt, backups: receipt.backups.map(backup => backup.profileId === row.profileId ? { ...backup, verifiedBackup } : backup) });
        withInstallationControl(control, () => { held(); const currentReceipt = StoppedControlUpgradeReceiptSchema.parse(receipt); validateControl(currentReceipt); writeControlUpgradeReceipt(intentPath, currentReceipt); });
      }
      if (controlUpgradeStep(receipt.phase, "publish") !== "run") fail("profile-control-upgrade-publication-uncertain");
      receipt = StoppedControlUpgradeReceiptSchema.parse({ ...receipt, phase: "publishing" });
      withInstallationControl(control, () => { held(); const currentReceipt = StoppedControlUpgradeReceiptSchema.parse(receipt); validateControl(currentReceipt); writeControlUpgradeReceipt(intentPath, currentReceipt); });
      for (const row of receipt.credentials) {
        const entry = inventoryProofs.get(row.profileId);
        if (entry === undefined) fail("profile-control-upgrade-inventory-required");
        publishStoppedCanonicalCredentials(readStoppedCredentialConversion(entry.proof, entry.claim).admission, entry.claim, row.plan);
      }
      withInstallationControl(control, () => finish(receipt, publicationProofs(receipt.document.profiles)));
      return { state: "upgraded" as const, runtimeAccess: prepared.runtimeAccess, profileCount: receipt.document.profiles.length, receiptId: receipt.operationId };
      } catch (error) {
        if (hasUnprovedSourceClosure(error)) { lease.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { lease, inventoryProofs, inventorySnapshots }, restore }); }
        throw error;
      }
    },
    release() {
      try {
        for (const snapshot of inventorySnapshots) {
          snapshot.dispose();
          inventorySnapshots.delete(snapshot);
        }
        for (const entry of inventoryProofs.values()) releaseStoppedCredentialConversion(entry.proof);
        inventoryProofs.clear(); issuedInventoryClaims.clear(); bindingProofs.clear(); retainedEvidence.release();
        if (ownsLease) { restore.release(); lease.release(); }
      } catch (error) {
        if (hasUnprovedSourceClosure(error)) {
          lease.retainSourceClosure(error);
          retainUnprovedSourceOwners(error, { admission: { lease, inventorySnapshots, inventoryProofs }, restore });
          throw error;
        }
        const failure = retainAuthoritySourceClosure([error], { admission: { lease, inventorySnapshots, inventoryProofs }, restore });
        lease.retainSourceClosure(failure);
        throw failure;
      }
    },
  });
}
