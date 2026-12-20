import type { PrivateFileLock } from "../configuration/credential-safe-file.js";
import { createProfileRegistryProof } from "./installation/profile-registry-proof.js";
import { createStoppedProfileLogout, observeColdLogoutLifetime } from "./installation/stopped-profile-logout.js";
import { convertStoppedLogin, readStoppedRegistry, preflightProfileFormats } from "./installation/profile-control-preflight.js";
import { createMachineRegistry } from "./installation/machine-registry.js";
import { createProfileAccountDeletion } from "./installation/profile-account-deletion.js";
import { createProfileDraftPublication, prepareIncompleteProfileDraft } from "./installation/profile-draft.js";
import { assertOnboardingFinishPublicationDocument, createProfileOnboardingFinish } from "./installation/profile-onboarding-finish.js";
import { createRegistryPublication, prepareProfileRegistryPublication, prepareRegistryWrite } from "./installation/registry-publication.js";
import { equalLocator, fail, readLocator } from "./installation-locator.js";
import type { LeaseCustody } from "./installation-runtime.js";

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
  const deleteProfileAccount = createProfileAccountDeletion({ control, resolvedLocator: locator, assertHeld, readRegistry, mutate });
  const logout = createStoppedProfileLogout({ control, workspace, resolvedLocator: locator, lifetime, assertHeld, assertCurrentLocator,
    readLocator, readRegistry, openProfilePublicationRead, coldLogoutObservations, mutate });
  return { registryReads, registryPublication, readStartupRegistry, readRegistry, mutate, reclassifyDraft, resumeIncompleteProfileDraft,
    abortUnpublishedProfile, deleteProfileAccount, logout, publishRegistration };
}

export { convertStoppedLogin, readMachineRegistry, prepareLeaseMethods, observeColdLogoutLifetime, preflightProfileFormats, prepareRegistryWrite };
