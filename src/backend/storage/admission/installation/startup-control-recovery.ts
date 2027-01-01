import { readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { LogoutOperationSchema, ProfileOperationSchema } from "../../../../models/profiles/profile.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { captureCanonicalCredentialStartupLocks } from "../../configuration/canonical-credential-store.js";
import { capturePriorPrivateFileLock, fileIdentityObservation, readPrivateFile, removeExactPath } from "../../configuration/credential-safe-file.js";
import { accountDeletionRecoveryPermitted, readAccountDeletionNotice, recordInterruptedAccountDeletion,
  type InterruptedAccountDeletion } from "../../maintenance/interrupted-account-deletion.js";
import type { FixedLayoutIntent } from "../../maintenance/fixed-layout.js";
import { fsyncPath } from "../../private-path.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../lifetime-lock.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { atomicJson, BROWSER_ROOTS_STAGE, fail, privateDirectory, readProfileEvidence, readStrict } from "./control-files.js";
import { equalLocator, rawLocator, type InstallationLocator } from "./locator-records.js";
import { AccountDeletionRefusedError, hasAccountDeletionPublicationStage, resumeAccountDeletionIntent } from "./account-deletion-intent.js";
import { finishAccountDeletion, recoverAccountDeletionPublication, retireUnappliedDeletionPublication } from "./profile-account-deletion.js";
import { prepareIncompleteProfileDraft, prepareUnpublishedDraftAbort } from "./profile-draft.js";
import { assertOnboardingFinishPublicationDocument } from "./profile-onboarding-finish.js";
import {
  assertConvertibleSetup,
  stoppedOperations,
  StoppedPublicationSchema,
  stoppedPublicationSource,
  ProfilePublicationSchema,
  profileOperationInventory,
  readProfilePublicationSource, matchesProfileRegistryContinuity
} from "./profile-registry-evidence.js";
import { prepareProfileRegistryPublication } from "./registry-publication.js";
import { assertLoginMembership, ProfileVerifierDocumentSchema } from "../../stopped-login-formats.js";
import { CONTROL } from "./root-ownership.js";
import type { observeColdLogoutLifetime } from "./stopped-profile-logout.js";

type RestoreRecovery = Readonly<{ operationId: string; restoreAdmission: OfflineMaintenanceOperation }>;
type StartupRecovery = Readonly<{
  workspace: string;
  lifetime: RuntimeLifetimeLock;
  options: Readonly<{ stoppedControlForward?: true; offlineOperation?: OfflineMaintenanceOperation; recoverAuthorityRestore?: RestoreRecovery; startupPredecessorRestore?: true }> | undefined;
  coldLogoutObservations: ReturnType<typeof observeColdLogoutLifetime>;
  readLocator(control: string, workspace: string, restoreRecovery?: RestoreRecovery): InstallationLocator;
  readMachineRegistry(control: string, locator: InstallationLocator, recoverPublication: false): unknown;
}>;
type StartupFiles = Readonly<{ control: string; machine: string; resolvedLocator: InstallationLocator; removals: (() => void)[] }>;

export function settleLoginControl(control: string, locator: InstallationLocator, assertHeld: () => void) {
  assertHeld();
  if (lstatMaybe(join(control, "account-deletion.json"))) return finishAccountDeletion(control, locator, assertHeld, "login");
  const path = join(control, "profile-publication.json");
  const result = StoppedPublicationSchema.safeParse(readProfileEvidence(path, z.unknown()));
  if (!result.success) fail("profile-login-upgrade-publication-invalid");
  const intent = result.data;
  const source = stoppedPublicationSource(control, locator);
  if (intent.installationId !== locator.installationId || intent.prior.installationId !== locator.installationId) fail("profile-registry-publication-conflict");
  if (intent.kind === "onboarding-finish") fail("profile-login-upgrade-registration-proof-required");
  if (intent.kind === "incomplete-profile-draft") fail("profile-login-upgrade-incomplete-personal-draft");
  assertLoginMembership(source.document, readStrict(join(locator.stateRoot, "machine", "profile-verifiers.json"), ProfileVerifierDocumentSchema));
  const finish = intent.kind === "draft-abort" ? prepareUnpublishedDraftAbort(control, locator, source, intent)
    : prepareProfileRegistryPublication({ control, resolvedLocator: locator, ...source, intent });
  for (const operation of stoppedOperations(locator.stateRoot)) {
    if (operation.kind !== "sign-up") continue;
    if (intent.kind === "draft-abort" && operation.operationId !== intent.capture.operation.operationId
      && operation.profileId === intent.capture.operation.profileId) fail("profile-draft-abort-control-changed");
    assertConvertibleSetup(source.document, operation);
  }
  assertHeld();
  finish();
}

function captureRestoreRemovals({ lifetime, workspace, coldLogoutObservations }: Pick<StartupRecovery, "lifetime" | "workspace" | "coldLogoutObservations">,
  { control, resolvedLocator: locator, removals }: StartupFiles) {
  const source = stoppedPublicationSource(control, locator);
  for (const operation of stoppedOperations(locator.stateRoot)) {
    if (operation.kind === "logout" && operation.phase !== "complete") {
      coldLogoutObservations.record(locator, operation, () => lifetime.assertStartupWorkspace(workspace));
    }
  }
  for (const row of source.document.profiles) {
    const remove = capturePriorPrivateFileLock(control, `stopped-store-${row.profileId}.lock`);
    if (remove) removals.push(remove);
  }
  removals.push(...captureCanonicalCredentialStartupLocks(lifetime, workspace, locator.stateRoot,
    { installationId: locator.installationId, abandonable: () => false }));
}

function restoresAtStartup(options: StartupRecovery["options"]): boolean {
  return options?.recoverAuthorityRestore !== undefined || options?.startupPredecessorRestore === true;
}

function captureCurrentControlRemovals(recovery: StartupRecovery, files: StartupFiles): void {
  const { options } = recovery, { control, machine } = files;
  const version = lstatMaybe(join(machine, "profile-registry-version.json")) === undefined ? undefined
    : readProfileEvidence(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() })).schemaVersion;
  const restoring = restoresAtStartup(options);
  const interrupted = version === 11 && !restoring && resumeInterruptedDeletion(recovery, files);
  if (hasAccountDeletionPublicationStage(join(control, "account-deletion.json"))) {
    if (version !== 11 || restoring) fail("account-deletion-publication-stage-conflict");
    recoverAccountDeletionPublication(control, files.resolvedLocator, startupDeletionGuard(recovery, files));
  }
  if (version === 10 && restoring) return captureRestoreRemovals(recovery, files);
  if (version !== 11 || lstatMaybe(join(control, "profile-control-upgrade.json"))) return;
  if (!interrupted) settleStartupAccountDeletion(recovery, files);
  if (interrupted) retireUnappliedDeletionPublication(control, files.resolvedLocator, interrupted.intent, startupDeletionGuard(recovery, files));
  prepareStartupPublication(recovery, files);
  if (interrupted) prepareInterruptedLogout(files, interrupted, startupDeletionGuard(recovery, files));
  recordStartupLogouts(recovery, files);
  captureStartupLocks(recovery, files);
}

function resumeInterruptedDeletion(recovery: StartupRecovery, files: StartupFiles): InterruptedAccountDeletion | undefined {
  const journal = join(files.control, "account-deletion.json"), { lifetime } = recovery;
  if (!accountDeletionRecoveryPermitted(lifetime) || !lstatMaybe(journal)) return undefined;
  try {
    const interrupted = resumeAccountDeletionIntent(journal, startupDeletionGuard(recovery, files));
    if (interrupted === undefined) return undefined;
    if (interrupted.intent.installationId !== files.resolvedLocator.installationId) fail("account-deletion-intent-changed");
    recordInterruptedAccountDeletion(lifetime, interrupted);
    return interrupted;
  } catch (cause) { throw new AccountDeletionRefusedError(cause); }
}

function prepareInterruptedLogout({ control, machine, resolvedLocator: locator }: StartupFiles, { intent }: InterruptedAccountDeletion, assertHeld: () => void): void {
  const { document, path, witness } = readProfilePublicationSource(control, locator), publication = join(control, "profile-publication.json");
  if (document.activeProfileId !== intent.profileId || document.sessionGeneration !== intent.confirmedEpoch || lstatMaybe(publication)
    || readAccountDeletionNotice(control)?.operationId === intent.operationId || profileOperationInventory(locator.stateRoot).length !== 0) return;
  const database = lstatMaybe(join(locator.stateRoot, "profiles", intent.profileId, "state.db"));
  if (database === undefined) throw new AccountDeletionRefusedError(new Error("account-deletion-workspace-missing"));
  const operation = LogoutOperationSchema.parse({ schemaVersion: 3, kind: "logout", operationId: intent.operationId, profileId: intent.profileId,
    sessionGeneration: intent.confirmedEpoch, at: systemClock.now().toISOString(), phase: "admitted",
    source: { database: fileIdentityObservation({ device: database.dev, inode: database.ino }, { preserveSafeNumbers: true }) } });
  const pending = ProfilePublicationSchema.parse({ kind: "profile", schemaVersion: 1, installationId: locator.installationId, prior: witness, document,
    operation: { kind: "write", operation } });
  if (pending.kind !== "profile") fail("profile-registry-publication-conflict");
  assertHeld();
  atomicJson(publication, pending);
  atomicJson(join(machine, "operations", `${operation.operationId}.json`), operation);
  prepareProfileRegistryPublication({ control, resolvedLocator: locator, path, document, witness, intent: pending })();
}

function settleStartupAccountDeletion(recovery: StartupRecovery, files: StartupFiles): void {
  const { control, resolvedLocator: locator } = files;
  if (!lstatMaybe(join(control, "account-deletion.json"))) return;
  finishAccountDeletion(control, locator, startupDeletionGuard(recovery, files), recovery.options?.stoppedControlForward === true);
}

function startupDeletionGuard(recovery: StartupRecovery, files: StartupFiles): () => void {
  return () => {
    const { lifetime, workspace, options } = recovery;
    lifetime.assertStartupWorkspace(workspace);
    if (options?.stoppedControlForward === true) {
      if (options.offlineOperation === undefined) fail("offline-maintenance-exclusive-root-required");
      lifetime.assertOfflineMaintenance(options.offlineOperation, workspace);
    }
    assertStartupLocator(recovery, files);
  };
}

function assertStartupLocator({ workspace, options, readLocator }: StartupRecovery, { control, resolvedLocator }: StartupFiles): void {
  if (!equalLocator(readLocator(control, workspace, options?.recoverAuthorityRestore), resolvedLocator)) fail("profile-machine-authority-changed");
}

function prepareStartupPublication({ readMachineRegistry }: StartupRecovery, { control, resolvedLocator: locator }: StartupFiles): void {
  const pending = lstatMaybe(join(control, "profile-publication.json")) === undefined ? undefined
    : readProfileEvidence(join(control, "profile-publication.json"), ProfilePublicationSchema);
  if (pending?.kind === "profile") {
    const source = readProfilePublicationSource(control, locator);
    prepareProfileRegistryPublication({ control, resolvedLocator: locator, ...source, intent: pending });
  } else readMachineRegistry(control, locator, false);
}

function recordStartupLogouts({ lifetime, workspace, coldLogoutObservations }: StartupRecovery, { machine, resolvedLocator: locator }: StartupFiles): void {
  for (const entry of profileOperationInventory(locator.stateRoot)) {
    const operation = readProfileEvidence(join(machine, "operations", `${entry.operationId}.json`), ProfileOperationSchema);
    if (operation.kind !== "logout" || operation.phase === "complete") continue;
    coldLogoutObservations.record(locator, operation, () => lifetime.assertStartupWorkspace(workspace));
  }
}

export function layoutWitnessLockOwners(intent: FixedLayoutIntent, restoreSource?: InstallationLocator) {
  const control = join(intent.targetWorkspace, CONTROL);
  const locator = rawLocator(control, intent.targetWorkspace);
  if (locator.installationId !== intent.installationId || locator.stateRoot !== join(intent.targetWorkspace, ".tracker", "data")
    || restoreSource && !equalLocator(locator, restoreSource)) fail("fixed-layout-registry-changed");
  if (lstatMaybe(join(control, "profile-publication.json")) || lstatMaybe(join(control, "account-deletion.json"))) {
    fail("profile-startup-workspace-publication-pending");
  }
  const source = readProfilePublicationSource(control, locator);
  if (!matchesProfileRegistryContinuity(locator, source)) fail("profile-registry-continuity-mismatch");
  return source.document.profiles.map(row => row.profileId);
}

function captureStartupLocks({ lifetime, workspace }: StartupRecovery, { control, machine, resolvedLocator: locator, removals }: StartupFiles): void {
  const registered = new Set(readProfilePublicationSource(control, locator).document.profiles.map(row => row.profileId));
  for (const id of registered) {
    const remove = capturePriorPrivateFileLock(control, `stopped-store-${id}.lock`);
    if (remove) removals.push(remove);
  }
  const operating = new Set(profileOperationInventory(locator.stateRoot)
    .map(entry => readProfileEvidence(join(machine, "operations", `${entry.operationId}.json`), ProfileOperationSchema).profileId));
  const publishing = lstatMaybe(join(control, "profile-publication.json")) !== undefined;
  removals.push(...captureCanonicalCredentialStartupLocks(lifetime, workspace, locator.stateRoot, { installationId: locator.installationId,
    abandonable: profileId => !publishing && !registered.has(profileId) && !operating.has(profileId) }));
}

function captureMachineRemovals(recovery: StartupRecovery, files: StartupFiles): void {
  const { machine, removals } = files;
  for (const name of [".profile-ops.lock", ".profile-registry.lock"]) {
    if (lstatMaybe(join(machine, name)) === undefined) continue;
    assertStartupLocator(recovery, files);
    prepareMachineLockPublication(recovery, files);
    const remove = capturePriorPrivateFileLock(machine, name);
    if (remove !== undefined) removals.push(remove);
  }
}

function prepareMachineLockPublication({ options, readMachineRegistry }: StartupRecovery, { control, machine, resolvedLocator: locator }: StartupFiles): void {
  const pending = lstatMaybe(join(control, "profile-publication.json")) === undefined ? undefined
    : readStrict(join(control, "profile-publication.json"), ProfilePublicationSchema);
  if (pending?.kind === "onboarding-finish") {
    readProfilePublicationSource(control, locator);
    assertOnboardingFinishPublicationDocument(locator, pending);
  } else if (pending?.kind === "incomplete-profile-draft") {
    readProfilePublicationSource(control, locator);
    prepareIncompleteProfileDraft(control, locator, pending);
  } else if (pending?.kind === "draft-abort") {
    const source = readProfilePublicationSource(control, locator);
    prepareUnpublishedDraftAbort(control, locator, source, pending);
  } else if (pending?.kind === "profile") {
    const source = readProfilePublicationSource(control, locator);
    prepareProfileRegistryPublication({ control, resolvedLocator: locator, ...source, intent: pending });
  } else if (restoresAtStartup(options) && readStrict(join(machine, "profile-registry-version.json"),
    z.strictObject({ schemaVersion: z.number().int() })).schemaVersion === 10) stoppedPublicationSource(control, locator);
  else readMachineRegistry(control, locator, false);
}

function captureBrowserRemovals({ machine, removals }: StartupFiles): void {
  if (lstatMaybe(machine) === undefined) return;
  const rootsLock = capturePriorPrivateFileLock(machine, ".browser-roots.lock");
  if (rootsLock !== undefined) removals.push(rootsLock);
  for (const name of readdirSync(machine)) {
    if (!BROWSER_ROOTS_STAGE.test(name)) continue;
    const path = join(machine, name), stage = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
    if (stage !== undefined) removals.push(() => { removeExactPath(path, stage.identity, false, "directory-integrity: browser-roots stage changed"); fsyncPath(machine); });
  }
}

export function initializeInstallationWorkspace(recovery: StartupRecovery): void {
  const { lifetime, workspace } = recovery;
  lifetime.initializeWorkspace(workspace, () => {
    lifetime.assertStartupWorkspace(workspace);
    const control = join(workspace, CONTROL);
    if (lstatMaybe(control) === undefined) return;
    assertNoSymlinkComponents(control); privateDirectory(control);
    const removals: (() => void)[] = [];
    const controlLock = capturePriorPrivateFileLock(control, ".installation-mutation.lock");
    if (controlLock !== undefined) removals.push(controlLock);
    const installed = lstatMaybe(join(control, "installation.json")) !== undefined && !lstatMaybe(join(control, "flat-start-clean.json"));
    if (!installed && hasAccountDeletionPublicationStage(join(control, "account-deletion.json"))) fail("account-deletion-publication-stage-conflict");
    if (installed) {
      const locator = rawLocator(control, workspace), machine = join(locator.stateRoot, "machine");
      assertNoSymlinkComponents(machine);
      const files = { control, machine, resolvedLocator: locator, removals };
      captureCurrentControlRemovals(recovery, files);
      captureMachineRemovals(recovery, files);
      captureBrowserRemovals(files);
    }
    for (const remove of removals) { lifetime.assertStartupWorkspace(workspace); remove(); }
  });
}
