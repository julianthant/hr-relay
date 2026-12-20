import type { RuntimeAdmission } from "../storage/admission/admission.js";
import type { Clock } from "../../rules/time/clock.js";
import type { ProfileOnboardingDuoProvider } from "./onboarding-duo.js";
import type { ChatGptAccountService } from "../accounts/chatgpt-account-service.js";
import type { SettingsRuntimeSnapshot } from "../runtime/settings/settings-runtime.js";
import type { ProfileActivity, ProfileRefusal, ProfileCancelling, ProfileIdleFence, ActiveProfileSession } from "./profile-session.js";
import type { CredentialStoreHooks } from "../storage/configuration/credential-store.js";
import type { CredentialStore } from "../../models/config/credential-store.js";
import type { LogoutOperation, ProfileAuthoritySnapshot } from "../../models/profiles/profile.js";
import { requireRuntimeAdmission } from "../storage/admission/admission-identity.js";
import { resolve } from "node:path";
import { mkdirSync, realpathSync } from "node:fs";
import { createProfileRegistry } from "./registry.js";
import { createProfileVerifiers } from "../storage/configuration/verifier-store.js";
import type { createProfileOnboarding } from "./profile-onboarding.js";
import { wireOnboarding } from "./session-drafts.js";
import { releaseOrdinary, releaseSettlement } from "./session-authority.js";

export function createSessionContext(input: {
  readonly machineRoot: string;
  readonly admission: RuntimeAdmission;
  readonly clock?: Clock;
  readonly onboardingDuo?: ProfileOnboardingDuoProvider;
  readonly account?: Pick<ChatGptAccountService, "readAuthority" | "revalidateAuthority">;
  readonly settings?: { read(): SettingsRuntimeSnapshot };
  readonly activity?: ProfileActivity;
  readonly credentialHooks?: CredentialStoreHooks;
  readonly credentialsFor?: (admission: RuntimeAdmission, purpose: "ordinary" | "settlement") => CredentialStore;
  readonly prepareLogout?: (profileId: string, admission: RuntimeAdmission) => Readonly<{ source: LogoutOperation["source"]; intentFailed(error: unknown): never }>;
  readonly prepareLogoutContinuation?: (operation: LogoutOperation) => void;
  readonly completedLogout?: (operationId: string) => Readonly<{ profileId: string; epoch: number }> | undefined;
  readonly closeStorage?: (profileId: string, admission: RuntimeAdmission) => void;
  readonly sessionChange?: (profileId: string) => { readonly state: "closed" } | ProfileRefusal | ProfileCancelling;
  readonly idleFence?: ProfileIdleFence;
}) {
  const admission = requireRuntimeAdmission(input.admission);
  admission.assertWritable();
  admission.checks.assertStateRoot(input.machineRoot);
  if (admission.stateRoot !== resolve(input.machineRoot)) throw new Error("profile machine root differs from admission");
  mkdirSync(input.machineRoot, { recursive: true, mode: 0o700 });
  const machineRoot = realpathSync(input.machineRoot);
  const registry = createProfileRegistry(admission);
  const verifiers = createProfileVerifiers(machineRoot);
  const sessions = new Map<string, { readonly hasRelayLogin: boolean; readonly profileId: string; readonly epoch: number; readonly admission: RuntimeAdmission }>();
  const onboardingSessions = new Map<string, { readonly operationId: string; readonly epoch: number }>();
  const completedOnboarding = new Map<string, { operationId: string; session: ActiveProfileSession }>();
  const storageAdmissions = new Map<string, { ordinary?: RuntimeAdmission; settlement?: RuntimeAdmission }>();
  const authoritySnapshots = new WeakSet<ProfileAuthoritySnapshot>();
  const commitHolds = new Set<string>();
  const ctx = { input, admission, machineRoot, registry, verifiers, sessions, onboardingSessions, completedOnboarding, storageAdmissions, authoritySnapshots, commitHolds, logoutContinuationGeneration: 0, get onboarding(): ReturnType<typeof createProfileOnboarding> { return onboarding; } };
  const onboarding = wireOnboarding(ctx);
  return ctx;
}

export type SessionContext = ReturnType<typeof createSessionContext>;

export function close(ctx: SessionContext): void {
  ctx.onboarding.assertClosed();
  ctx.logoutContinuationGeneration++;
  ctx.sessions.clear();
  ctx.onboardingSessions.clear();
  ctx.completedOnboarding.clear();
  for (const profileId of ctx.storageAdmissions.keys()) {
    releaseOrdinary(ctx, profileId);
    releaseSettlement(ctx, profileId);
    ctx.storageAdmissions.delete(profileId);
  }
}

export function closeOnboarding(ctx: SessionContext): Promise<void> { return ctx.onboarding.close(); }
