import type { ProfileBusyCounts, ProfileOnboardingState } from "../../models/profiles/public-profile.js";
import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import type { CredentialInventory } from "./credential-inventory.js";
import { withOperationProof } from "../storage/configuration/credential-safe-file.js";
import { createSessionContext, close, closeOnboarding } from "./session-context.js";
import { readDuoKeys, changeDuoKey, beginDuoReenrol, readDuoReenrol, showDuoReenrolBrowser, reopenDuoReenrolBrowser, openDuoReenrolPortal, startDuoReenrol, confirmDuoReenrol, cancelDuoReenrolAttempt, cancelDuoReenrol, closeDuoReenrol, commitDuoReenrol, duoReenrolCommitHeld } from "./session-reenrol.js";
import { signUp, assertOnboardingAbort, readOnboarding, showOnboardingBrowser, reopenOnboardingBrowser, openOnboardingPortal, startOnboardingDuo, confirmOnboardingDuo, cancelOnboardingDuo, completeOnboarding, cancelOnboarding } from "./session-sign-up.js";
import { recoverOnboarding } from "./session-recovery.js";
import { reconcileDuoReenrolCommits } from "./session-duo-commit.js";
import { signIn, openInstallationPerson, resumeSignedInProfile, changePassword, changeUsername, changeDetails } from "./session-login.js";
import { accountOf } from "./session-authority.js";
import { logOut, confirmPendingLogoutLogin, authorizeLogoutContinuation, resumeLogout, deleteLoggedOutAccount, logoutOperations } from "./session-logout.js";
import { prepareCurrentStorage, readCurrentAuthority, revalidateAuthority } from "./session-snapshot.js";
import { readFile } from "./session-file.js";

export interface ProfileActivity {
  hasUnquiescedWork(profileId: string): boolean;
  busyCounts?(profileId: string): ProfileBusyCounts | undefined;
  requestCancellation?(profileId: string): void;
}

export interface ProfileIdleFence {
  withIdleProfile<T>(profileId: string, body: () => T): T;
}

export interface ActiveProfileSession {
  readonly state: "active";
  readonly token: string;
  readonly epoch: number;
  readonly profileId: string;
}

export interface OnboardingProfileSession extends ProfileOnboardingState {
  readonly token: string;
}

export interface ProfileRefusal {
  readonly state: "refused";
  readonly code: ErrorCatalogCode;
  readonly message: string;
  readonly busyCounts?: ProfileBusyCounts | undefined;
  readonly operationId?: string;
}

export interface ProfileLogoutResult extends ProfileRefusal {
  readonly inventory?: CredentialInventory;
}

export interface ProfileCancelling {
  readonly state: "cancelling";
  readonly code: ErrorCatalogCode;
  readonly message: string;
  readonly busyCounts?: ProfileBusyCounts | undefined;
  readonly operationId?: string;
}

function withProvedOperations<T extends object>(api: T): T {
  const proved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(api)) {
    proved[key] = typeof value === "function"
      ? (...args: unknown[]) => withOperationProof(() => (value as (...inner: unknown[]) => unknown).apply(api, args))
      : value;
  }
  return Object.freeze(proved) as T;
}

export function createProfileSession(input: Parameters<typeof createSessionContext>[0]) {
  const ctx = createSessionContext(input);
  return withProvedOperations({
    close: close.bind(null, ctx),
    closeOnboarding: closeOnboarding.bind(null, ctx),
    readDuoKeys: readDuoKeys.bind(null, ctx),
    changeDuoKey: changeDuoKey.bind(null, ctx),
    beginDuoReenrol: beginDuoReenrol.bind(null, ctx),
    readDuoReenrol: readDuoReenrol.bind(null, ctx),
    showDuoReenrolBrowser: showDuoReenrolBrowser.bind(null, ctx),
    reopenDuoReenrolBrowser: reopenDuoReenrolBrowser.bind(null, ctx),
    openDuoReenrolPortal: openDuoReenrolPortal.bind(null, ctx),
    startDuoReenrol: startDuoReenrol.bind(null, ctx),
    confirmDuoReenrol: confirmDuoReenrol.bind(null, ctx),
    cancelDuoReenrolAttempt: cancelDuoReenrolAttempt.bind(null, ctx),
    cancelDuoReenrol: cancelDuoReenrol.bind(null, ctx),
    closeDuoReenrol: closeDuoReenrol.bind(null, ctx),
    commitDuoReenrol: commitDuoReenrol.bind(null, ctx),
    duoReenrolCommitHeld: duoReenrolCommitHeld.bind(null, ctx),
    signUp: signUp.bind(null, ctx),
    assertOnboardingAbort: assertOnboardingAbort.bind(null, ctx),
    readOnboarding: readOnboarding.bind(null, ctx),
    showOnboardingBrowser: showOnboardingBrowser.bind(null, ctx),
    reopenOnboardingBrowser: reopenOnboardingBrowser.bind(null, ctx),
    openOnboardingPortal: openOnboardingPortal.bind(null, ctx),
    startOnboardingDuo: startOnboardingDuo.bind(null, ctx),
    confirmOnboardingDuo: confirmOnboardingDuo.bind(null, ctx),
    cancelOnboardingDuo: cancelOnboardingDuo.bind(null, ctx),
    completeOnboarding: completeOnboarding.bind(null, ctx),
    cancelOnboarding: cancelOnboarding.bind(null, ctx),
    recoverOnboarding: recoverOnboarding.bind(null, ctx),
    reconcileDuoReenrolCommits: reconcileDuoReenrolCommits.bind(null, ctx),
    signIn: signIn.bind(null, ctx),
    openInstallationPerson: openInstallationPerson.bind(null, ctx), resumeSignedInProfile: resumeSignedInProfile.bind(null, ctx),
    changePassword: changePassword.bind(null, ctx),
    changeUsername: changeUsername.bind(null, ctx),
    account: accountOf.bind(null, ctx),
    changeDetails: changeDetails.bind(null, ctx),
    logOut: logOut.bind(null, ctx),
    confirmPendingLogoutLogin: confirmPendingLogoutLogin.bind(null, ctx),
    authorizeLogoutContinuation: authorizeLogoutContinuation.bind(null, ctx),
    resumeLogout: resumeLogout.bind(null, ctx),
    deleteLoggedOutAccount: deleteLoggedOutAccount.bind(null, ctx),
    logoutOperations: logoutOperations.bind(null, ctx),
    prepareCurrentStorage: prepareCurrentStorage.bind(null, ctx),
    readCurrentAuthority: readCurrentAuthority.bind(null, ctx),
    revalidateAuthority: revalidateAuthority.bind(null, ctx),
    readFile: readFile.bind(null, ctx),
  });
}
