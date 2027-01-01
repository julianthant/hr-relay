import { join } from "node:path";
import type { ProfileOperation, SignUpOperation } from "../../../models/profiles/profile.js";
import type { PrivateFileLock } from "../configuration/credential-safe-file.js";
import { createProfileRegistryProof } from "./installation/profile-registry-proof.js";
import { createStoppedProfileLogout, observeColdLogoutLifetime } from "./installation/stopped-profile-logout.js";
import { convertStoppedLogin as publishLogin, readStoppedRegistry, readPublishedWorkspace, preflightProfileFormats as checkProfileFormats } from "./installation/profile-control-preflight.js";
import { createMachineRegistry } from "./installation/machine-registry.js";
import { createProfileAccountDeletion, matchesLayoutDeletion } from "./installation/profile-account-deletion.js";
import { createProfileDraftPublication, prepareIncompleteProfileDraft } from "./installation/profile-draft.js";
import { assertOnboardingFinishPublicationDocument, createProfileOnboardingFinish } from "./installation/profile-onboarding-finish.js";
import { createRegistryPublication, prepareProfileRegistryPublication, prepareRegistryWrite, retirePublishedWorkspace } from "./installation/registry-publication.js";
import { assertLocatorRootOwnership, equalLocator, fail, fixedLockRoot, readLocator } from "./installation-locator.js";
import type { LeaseCustody } from "./installation-runtime.js";
import type { RuntimeLocator } from "./installation.js";
import { lstatMaybe } from "./process-root.js";
import type { ValidateWorkspaceRow } from "./workspace-registration-custody.js";

export { readProfilePublicationRegistry, type ProfilePublicationRead } from "./installation/machine-registry.js";
export { PROFILE_CUSTODY_PROOF } from "./installation/profile-registry-proof.js";

type RegistryInput = Parameters<typeof createStoppedProfileLogout>[0];
type LeaseInput = Pick<RegistryInput, "control" | "workspace" | "lifetime" | "coldLogoutObservations"> & {
  mode: "shared" | "exclusive";
  options: { stoppedControlForward?: true; readonlyControl?: true } | undefined;
};

const { readMachineRegistry, openProfilePublicationRead } = createMachineRegistry({
  prepareRegistryPublication: prepareProfileRegistryPublication,
  assertOnboardingFinish: assertOnboardingFinishPublicationDocument,
  prepareIncompleteDraft: prepareIncompleteProfileDraft,
});

function prepareLeaseMethods({ control, workspace, mode, lifetime, options, coldLogoutObservations }: LeaseInput, custody: LeaseCustody) {
  const { resolvedLocator: locator, assertHeld, retainSourceClosure } = custody;
  function assertCurrentLocator(): void {
    if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-machine-authority-changed");
  }
  const readStartupRegistry = () => readStoppedRegistry(control, locator, options?.stoppedControlForward === true, assertHeld);
  const { reads: registryReads, proofInvalidation } = createProfileRegistryProof({
    control, workspace, resolvedLocator: locator, assertHeld, retainSourceClosure, mutate,
    readStoppedRegistry: readStartupRegistry,
    assertCurrentLocator,
    readMachineRegistry: recoverPublication => readMachineRegistry(control, locator, recoverPublication),
    stoppedControlForward: () => options?.stoppedControlForward === true,
    readonlyControl: () => options?.readonlyControl === true,
  });
  function mutate<T>(callback: (held: PrivateFileLock) => T): T {
    return custody.mutate(callback, proofInvalidation);
  }
  const { withRegistryMutation, ...registryPublication } = createRegistryPublication({
    control, mode, resolvedLocator: locator, mutate, assertCurrentLocator, readCurrentRegistry: () => readMachineRegistry(control, locator),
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
  const accountDeletion = createProfileAccountDeletion({ control, resolvedLocator: locator, assertHeld, assertCurrentLocator, readRegistry, mutate });
  const logout = createStoppedProfileLogout({ control, workspace, resolvedLocator: locator, lifetime, assertHeld, assertCurrentLocator,
    readLocator, readRegistry, openProfilePublicationRead, coldLogoutObservations, mutate });
  return { registryReads, registryPublication, readStartupRegistry, readRegistry, mutate, reclassifyDraft, resumeIncompleteProfileDraft,
    abortUnpublishedProfile, ...accountDeletion, logout, publishRegistration };
}

function loginLocatorChecks(control: string, workspace: string) {
  const readCurrent = () => readLocator(control, workspace);
  return {
    assertOwnership: (locator: Parameters<typeof assertLocatorRootOwnership>[1]) => assertLocatorRootOwnership(workspace, locator),
    assertCurrent(locator: Parameters<typeof assertLocatorRootOwnership>[1], reason = "profile-machine-authority-changed") {
      if (!equalLocator(readCurrent(), locator)) fail(reason);
    },
    lockRoot: fixedLockRoot(workspace),
  };
}

export function preflightProfileFormats(input: Parameters<typeof checkProfileFormats>[0], recovery: Parameters<typeof checkProfileFormats>[1]): void {
  checkProfileFormats(input, recovery, loginLocatorChecks(input.control, input.workspace));
}

export function convertStoppedLogin(input: Parameters<typeof publishLogin>[0], assertStopped: () => void): void {
  publishLogin(input, assertStopped, loginLocatorChecks(input.control, input.workspace));
}

export const layoutRegistry = Object.freeze({ readMachineRegistry, matchesLayoutDeletion });
export { readMachineRegistry, prepareLeaseMethods, observeColdLogoutLifetime, prepareRegistryWrite };


type WorkspaceRegistrationRead = Readonly<{
  control: string;
  locator: RuntimeLocator;
  operation: SignUpOperation;
  validate: ValidateWorkspaceRow;
}>;

function checkedPublishedWorkspace({ control, locator, operation, validate }: WorkspaceRegistrationRead) {
  const source = readPublishedWorkspace(control, locator, operation.profileId);
  if (source !== undefined) validate(source.document, source.row, operation);
  return source;
}

export function hasPublishedWorkspace(input: WorkspaceRegistrationRead): boolean {
  return checkedPublishedWorkspace(input) !== undefined;
}

export function settlePublishedWorkspace(input: WorkspaceRegistrationRead, custody: Readonly<{
  assertStopped: () => void;
  readOperations: () => readonly ProfileOperation[];
  proveCredentials: () => void;
}>): void {
  const { control, locator, operation } = input;
  const source = checkedPublishedWorkspace(input);
  if (source === undefined) return;
  if (custody.readOperations().some(entry => entry.operationId !== operation.operationId && (entry.kind !== "logout" || entry.phase !== "complete"))
    || lstatMaybe(join(locator.stateRoot, "machine", "credential-operations", `${operation.profileId}.json`))) throw new Error("profile-startup-workspace-operation-pending");
  custody.proveCredentials();
  retirePublishedWorkspace({ ...source, control, resolvedLocator: locator }, operation.operationId, custody.assertStopped);
}
