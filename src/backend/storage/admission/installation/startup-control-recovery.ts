import { readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ProfileOperationSchema } from "../../../../models/profiles/profile.js";
import { previewRuntime } from "../../../app/config/runtime-isolation.js";
import { captureCanonicalCredentialStartupLocks } from "../../configuration/canonical-credential-store.js";
import { capturePriorPrivateFileLock, readPrivateFile, removeExactPath } from "../../configuration/credential-safe-file.js";
import { fsyncPath } from "../../private-path.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../lifetime-lock.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { fail, privateDirectory, readProfileEvidence, readStrict } from "./control-files.js";
import { equalLocator, rawLocator, type InstallationLocator } from "./locator-records.js";
import { finishAccountDeletion } from "./profile-account-deletion.js";
import { prepareIncompleteProfileDraft, prepareUnpublishedDraftAbort } from "./profile-draft.js";
import { assertOnboardingFinishPublicationDocument } from "./profile-onboarding-finish.js";
import { ProfilePublicationSchema, profileOperationInventory, readProfilePublicationSource } from "./profile-registry-evidence.js";
import { prepareProfileRegistryPublication } from "./registry-publication.js";
import { BROWSER_ROOTS_STAGE } from "./registry-file-witness.js";
import { CONTROL } from "./root-ownership.js";
import type { observeColdLogoutLifetime } from "./stopped-profile-logout.js";

type RestoreRecovery = Readonly<{ operationId: string; restoreAdmission: OfflineMaintenanceOperation }>;
type StartupRecovery = Readonly<{
  workspace: string;
  lifetime: RuntimeLifetimeLock;
  options: Readonly<{ stoppedControlForward?: true; offlineOperation?: OfflineMaintenanceOperation; recoverAuthorityRestore?: RestoreRecovery }> | undefined;
  coldLogoutObservations: ReturnType<typeof observeColdLogoutLifetime>;
  readLocator(control: string, workspace: string, restoreRecovery?: RestoreRecovery): InstallationLocator;
  readMachineRegistry(control: string, locator: InstallationLocator, recoverPublication: false): unknown;
}>;
type StartupFiles = Readonly<{ control: string; machine: string; resolvedLocator: InstallationLocator; removals: (() => void)[] }>;

function captureCurrentControlRemovals({ lifetime, workspace, options, coldLogoutObservations, readMachineRegistry }: StartupRecovery,
  { control, machine, resolvedLocator: locator, removals }: StartupFiles): void {
  const marker = lstatMaybe(join(machine, "profile-registry-version.json")) === undefined ? undefined
    : readProfileEvidence(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() }));
  if (marker?.schemaVersion !== 10 || lstatMaybe(join(control, "profile-control-upgrade.json"))) return;
  if (lstatMaybe(join(control, "account-deletion.json"))) {
    finishAccountDeletion(control, locator, () => {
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
    const source = readProfilePublicationSource(control, locator);
    prepareProfileRegistryPublication({ control, resolvedLocator: locator, ...source, intent: pending });
  } else readMachineRegistry(control, locator, false);
  for (const entry of profileOperationInventory(locator.stateRoot)) {
    const operation = readProfileEvidence(join(machine, "operations", `${entry.operationId}.json`), ProfileOperationSchema);
    if (operation.kind !== "logout" || operation.phase === "complete") continue;
    coldLogoutObservations.record(locator, operation, () => lifetime.assertStartupWorkspace(workspace));
  }
  const registered = new Set(readProfilePublicationSource(control, locator).document.profiles.map(row => row.profileId));
  const operating = new Set(profileOperationInventory(locator.stateRoot)
    .map(entry => readProfileEvidence(join(machine, "operations", `${entry.operationId}.json`), ProfileOperationSchema).profileId));
  const publishing = lstatMaybe(join(control, "profile-publication.json")) !== undefined;
  removals.push(...captureCanonicalCredentialStartupLocks(lifetime, workspace, locator.stateRoot, locator.installationId,
    profileId => !publishing && !registered.has(profileId) && !operating.has(profileId)));
}

function captureMachineRemovals({ workspace, options, readLocator, readMachineRegistry }: StartupRecovery,
  { control, machine, resolvedLocator: locator, removals }: StartupFiles): void {
  for (const name of [".profile-ops.lock", ".profile-registry.lock"]) {
    if (lstatMaybe(join(machine, name)) === undefined) continue;
    if (!equalLocator(readLocator(control, workspace, options?.recoverAuthorityRestore), locator)) fail("profile-machine-authority-changed");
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
    } else readMachineRegistry(control, locator, false);
    const remove = capturePriorPrivateFileLock(machine, name);
    if (remove !== undefined) removals.push(remove);
  }
}

function captureBrowserRemovals({ machine, removals }: StartupFiles): void {
  // Startup custody rules out a live browser-registry writer. An unrenamed stage is unpublished.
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
    if (previewRuntime?.storeDirectory === workspace) return;
    const control = join(workspace, CONTROL);
    if (lstatMaybe(control) === undefined) return;
    assertNoSymlinkComponents(control); privateDirectory(control);
    const removals: (() => void)[] = [];
    const controlLock = capturePriorPrivateFileLock(control, ".installation-mutation.lock");
    if (controlLock !== undefined) removals.push(controlLock);
    if (lstatMaybe(join(control, "installation.json")) !== undefined) {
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
