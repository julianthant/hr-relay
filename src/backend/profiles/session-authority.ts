import { type ErrorCatalogCode, operatorFailureSentence } from "../../models/failures/error-catalog.js";
import type { ProfileRefusal, ProfileCancelling } from "./profile-session.js";
import { type ProfileBusyCounts, type ProfileAccount, profileAccount } from "../../models/profiles/public-profile.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import type { SessionContext } from "./session-context.js";
import { profileDetailsPatch, type ProfileDetailsChange, type ProfileOperation, type ProfileRegistryRow, type LogoutOperation } from "../../models/profiles/profile.js";
import { createCredentialStore, assertCredentialStoreOwner } from "../storage/configuration/credential-store.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { ProfileRegistryAuthorityError, withProfileLock } from "./registry.js";

export function refusal(code: ErrorCatalogCode, operationId?: string): ProfileRefusal {
  return { state: "refused", code, message: operatorFailureSentence(code), ...(operationId === undefined ? {} : { operationId }) };
}

export function cancelling(operationId?: string, busyCounts?: ProfileBusyCounts): ProfileCancelling {
  return {
    state: "cancelling",
    code: "PROFILE_LOGOUT_BLOCKED",
    message: operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"),
    ...(operationId === undefined ? {} : { operationId }),
    ...(busyCounts === undefined ? {} : { busyCounts }),
  };
}


export function retainOnboardingBrowserFailure(error: unknown): never {
  if (!hasUnprovedSourceClosure(error) && !(error instanceof ProfileSessionRefusedError && error.code === "BROWSER_CLOSURE_UNPROVED")) throw error;
  throw new ProfileSessionRefusedError("BROWSER_CLOSURE_UNPROVED", { cause: error });
}

export function writeOperation(ctx: SessionContext, operation: ProfileOperation): void {
  ctx.admission.machine.publishProfileOperation(operation);
}

export function readOperations(ctx: SessionContext): readonly ProfileOperation[] {
  ctx.registry.read();
  return ctx.admission.machine.readProfileOperations();
}

export function deleteOperation(ctx: SessionContext, operationId: string): void {
  ctx.admission.machine.publishProfileOperation(operationId);
}

export function storeFor(ctx: SessionContext, profileId: string, capability = admittedProfile(ctx, profileId), purpose: "ordinary" | "settlement" = "ordinary") {
  const profileRoot = ctx.registry.profileRoot(profileId);
  const store = ctx.input.credentialsFor?.(capability, purpose) ?? createCredentialStore({
    admission: capability,
    stateRoot: profileRoot,
    hooks: ctx.input.credentialHooks,
  });
  assertCredentialStoreOwner(store, capability);
  return store;
}

export function accountOf(ctx: SessionContext, row: ProfileRegistryRow): ProfileAccount {
  return profileAccount(row, storeFor(ctx, row.profileId).read().entries.ucpathUserId?.value);
}

export function releaseOrdinary(ctx: SessionContext, profileId: string): void {
  const entry = ctx.storageAdmissions.get(profileId), capability = entry?.ordinary;
  if (entry === undefined || capability === undefined) return;
  ctx.input.closeStorage?.(profileId, capability);
  capability.release();
  delete entry.ordinary;
  if (entry.settlement === undefined) ctx.storageAdmissions.delete(profileId);
}

export function releaseSettlement(ctx: SessionContext, profileId: string): void {
  const entry = ctx.storageAdmissions.get(profileId), capability = entry?.settlement;
  if (entry === undefined || capability === undefined) return;
  ctx.input.closeStorage?.(profileId, capability);
  capability.release();
  delete entry.settlement;
  if (entry.ordinary === undefined) ctx.storageAdmissions.delete(profileId);
}

export function admittedProfile(ctx: SessionContext, profileId: string): RuntimeAdmission {
  ctx.admission.assertLive();
  ctx.admission.checks.assertStateRoot(ctx.machineRoot);
  let capability = ctx.storageAdmissions.get(profileId)?.ordinary;
  if (capability === undefined) {
    capability = ctx.admission.profiles.admitProfile(profileId);
    if (capability.checks.isProfileInitialization() && !existsSync(join(capability.stateRoot, "state.db"))) AuthorityDatabase.stopped.initializeProfile(capability);
    ctx.storageAdmissions.set(profileId, { ...ctx.storageAdmissions.get(profileId), ordinary: capability });
  }
  if (capability.stateRoot !== ctx.registry.profileRoot(profileId)) throw new Error("profile root differs from admission");
  capability.checks.assertStateRoot(capability.stateRoot);
  return capability;
}

export function requireSession(ctx: SessionContext, token: string): { profileId: string; epoch: number; admission: RuntimeAdmission } | ProfileRefusal {
  ctx.admission.assertLive();
  const session = ctx.sessions.get(token);
  if (session === undefined) return refusal("PROFILE_SESSION_STALE");
  let current;
  try { current = ctx.registry.read(); }
  catch (error) {
    if (error instanceof ProfileRegistryAuthorityError) return refusal(error.code);
    throw error;
  }
  const row = current.profiles.find(entry => entry.profileId === session.profileId);
  if (current.activeProfileId !== session.profileId || current.sessionGeneration !== session.epoch
    || row?.lifecycle !== "ready" || row.credentialState !== "saved"
    || (row.registration.onboardingCompletion === undefined && !row.registration.workspace)
    || ctx.commitHolds.has(session.profileId)
    || ctx.admission.machine.readProfileOperations().some(operation => operation.kind === "logout" ? operation.phase !== "complete"
      : operation.profileId === session.profileId && (operation.kind === "sign-up" || operation.commit !== undefined))) {
    ctx.sessions.delete(token);
    return refusal("PROFILE_SESSION_STALE");
  }
  session.admission.assertLive();
  admittedProfile(ctx, session.profileId);
  return session;
}


export function openLogout(ctx: SessionContext, profileId: string): LogoutOperation | undefined {
  return readOperations(ctx).find((operation): operation is LogoutOperation => operation.kind === "logout" && operation.profileId === profileId && operation.phase !== "complete");
}

export function quiescence(ctx: SessionContext, profileId: string): "idle" | "busy" | "uncertain" {
  if (ctx.input.activity === undefined) return "uncertain";
  try {
    const result = ctx.input.activity.hasUnquiescedWork(profileId);
    if (result === true) return "busy";
    if (result === false) return "idle";
    return "uncertain";
  } catch {
    return "uncertain";
  }
}

export function changeDetails(ctx: SessionContext, token: string, change: ProfileDetailsChange): { readonly state: "changed"; readonly account: ProfileAccount } | ProfileRefusal {
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  const checked = profileDetailsPatch(change);
  if ("refused" in checked) return refusal(checked.refused);
  return withProfileLock(ctx.machineRoot, () => {
    const session = requireSession(ctx, token);
    if ("state" in session) return session;
    const row = ctx.registry.read().profiles.find(entry => entry.profileId === session.profileId);
    if (row === undefined) return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
    if (row.registration.workspace && (change.name !== undefined || change.initials !== undefined)) return refusal("PROFILE_DISPLAY_NAME_REFUSED");
    const account = accountOf(ctx, { ...row, ...checked.patch });
    ctx.registry.update(session.profileId, checked.patch);
    return { state: "changed", account };
  });
}
