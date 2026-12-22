import type { SessionContext } from "./session-context.js";
import { type SignUpOperation, type ProfileRegistryRow, assertFinishedProfileOnboarding } from "../../models/profiles/profile.js";
import type { ActiveProfileSession, ProfileCancelling, ProfileRefusal } from "./profile-session.js";
import { settleSignUp, reenrolmentFor, assertPublishedFinish, requireOnboardingSession, requireOnboarding, onboardingState, signUpDraft } from "./session-drafts.js";
import { storeFor, admittedProfile, readOperations, refusal, deleteOperation, openLogout, cancelling, writeOperation,
  retainOnboardingBrowserFailure, releaseOrdinary, requireSession } from "./session-authority.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { initializeCanonicalCredentials, eraseCanonicalDraftCredentials, captureCanonicalDraftErasure } from "../storage/configuration/canonical-credential-store.js";
import { withProfileLock } from "./registry.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { randomBytes, randomUUID } from "node:crypto";
import { multiplePeopleRefusal, type ProfileOnboardingState, type ProfileOnboardingMethod } from "../../models/profiles/public-profile.js";
import { systemClock } from "../../rules/time/clock.js";
import { discardDuoReenrol } from "./session-duo-commit.js";
import { initialDocument } from "../storage/configuration/credential-store.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { assertErasureSettled } from "./session-logout.js";

function publishSignUp(ctx: SessionContext, operation: SignUpOperation): ActiveProfileSession { return activatePerson(ctx, settleSignUp(ctx, operation)); }

export async function cancelOnboarding(ctx: SessionContext, token: string, operationId: string): Promise<{ readonly state: "signed-out" }> {
  requireOnboardingSession(ctx, token, operationId);
  withProfileLock(ctx.machineRoot, () => {
    const operation = requireOnboarding(ctx, token, operationId, true);
    if (operation.onboarding?.finish !== undefined) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
    ctx.onboarding.beginTransition(operationId);
  });
  try { await ctx.onboarding.drain(operationId).catch(retainOnboardingBrowserFailure); }
  finally { ctx.onboarding.endTransition(operationId); }
  withProfileLock(ctx.machineRoot, () => {
    const operation = requireOnboarding(ctx, token, operationId, true), draft = operation.onboarding;
    if (draft === undefined || draft.finish !== undefined) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
    if (draft.abort === undefined) writeOperation(ctx, { ...operation, onboarding: { ...draft,
      abort: { operationId: randomUUID(), generation: operation.credentials.generation + 1 } } });
  });
  return withProfileLock(ctx.machineRoot, () => {
    const operation = requireOnboarding(ctx, token, operationId, true);
    ctx.onboarding.assertAbortable(operationId);
    if (ctx.admission.machine.abortUnpublishedProfile(operation)) {
      for (const [current, pending] of ctx.onboardingSessions) if (pending.operationId === operationId) ctx.onboardingSessions.delete(current);
      return { state: "signed-out" };
    }
    const profile = ctx.storageAdmissions.get(operation.profileId)?.ordinary ?? ctx.admission.profiles.admitProfileAbort(operation.operationId);
    ctx.storageAdmissions.set(operation.profileId, { ...ctx.storageAdmissions.get(operation.profileId), ordinary: profile });
    eraseCanonicalDraftCredentials(ctx.admission, profile, operation);
    const head = captureCanonicalDraftErasure(ctx.admission, profile, operation);
    releaseOrdinary(ctx, operation.profileId);
    ctx.admission.machine.abortUnpublishedProfile(operation, head);
    for (const [current, pending] of ctx.onboardingSessions) if (pending.operationId === operationId) ctx.onboardingSessions.delete(current);
    return { state: "signed-out" };
  });
}

export function assertOnboardingAbort(ctx: SessionContext, token: string, operationId: string): void {
  requireOnboardingSession(ctx, token, operationId);
  withProfileLock(ctx.machineRoot, () => requireOnboarding(ctx, token, operationId, true));
}

export function readOnboarding(ctx: SessionContext, token: string, operationId: string): ProfileOnboardingState {
  requireOnboardingSession(ctx, token, operationId);
  return withProfileLock(ctx.machineRoot, () => onboardingState(ctx, requireOnboarding(ctx, token, operationId, true)));
}

export async function showOnboardingBrowser(ctx: SessionContext, token: string, operationId: string): Promise<ProfileOnboardingState> {
  requireOnboarding(ctx, token, operationId);
  await ctx.onboarding.showBrowser(operationId).catch(retainOnboardingBrowserFailure);
  return onboardingState(ctx, requireOnboarding(ctx, token, operationId));
}

export async function reopenOnboardingBrowser(ctx: SessionContext, token: string, operationId: string, generation: number): Promise<ProfileOnboardingState> {
  requireOnboarding(ctx, token, operationId);
  await ctx.onboarding.reopenBrowser(operationId, generation);
  return onboardingState(ctx, requireOnboarding(ctx, token, operationId));
}

export async function openOnboardingPortal(ctx: SessionContext, token: string, operationId: string): Promise<ProfileOnboardingState> {
  requireOnboarding(ctx, token, operationId);
  await ctx.onboarding.openPortal(operationId).catch(retainOnboardingBrowserFailure);
  return onboardingState(ctx, requireOnboarding(ctx, token, operationId));
}

export async function startOnboardingDuo(ctx: SessionContext, token: string, operationId: string, method: ProfileOnboardingMethod): Promise<ProfileOnboardingState> {
  requireOnboardingSession(ctx, token, operationId);
  withProfileLock(ctx.machineRoot, () => requireOnboarding(ctx, token, operationId));
  await ctx.onboarding.start(operationId, method).catch(retainOnboardingBrowserFailure);
  return onboardingState(ctx, requireOnboarding(ctx, token, operationId));
}

export function confirmOnboardingDuo(ctx: SessionContext, { token, operationId, method, attemptId }: {
  token: string, operationId: string, method: ProfileOnboardingMethod, attemptId: string }): ProfileOnboardingState {
  requireOnboardingSession(ctx, token, operationId);
  withProfileLock(ctx.machineRoot, () => requireOnboarding(ctx, token, operationId));
  ctx.onboarding.confirm(operationId, method, attemptId);
  return onboardingState(ctx, requireOnboarding(ctx, token, operationId));
}

export async function cancelOnboardingDuo(ctx: SessionContext, { token, operationId, method, attemptId }: { token: string,
  operationId: string, method: ProfileOnboardingMethod, attemptId: string }): Promise<ProfileOnboardingState> {
  requireOnboardingSession(ctx, token, operationId);
  withProfileLock(ctx.machineRoot, () => requireOnboarding(ctx, token, operationId));
  await ctx.onboarding.cancelAttempt(operationId, method, attemptId).catch(retainOnboardingBrowserFailure);
  return onboardingState(ctx, requireOnboarding(ctx, token, operationId));
}

export async function completeOnboarding(ctx: SessionContext, token: string, operationId: string): Promise<ActiveProfileSession> {
  const completed = ctx.completedOnboarding.get(token);
  if (completed !== undefined) {
    if (completed.operationId !== operationId || "state" in requireSession(ctx, completed.session.token)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    return completed.session;
  }
  const initial = requireOnboarding(ctx, token, operationId);
  ctx.onboarding.assertBrowserAvailable(operationId);
  if (onboardingState(ctx, initial).step !== "ready") throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  if (!ctx.registry.read().profiles.some(row => row.profileId === initial.profileId)) {
    ctx.onboarding.beginTransition(operationId);
    try { await ctx.onboarding.drain(operationId).catch(retainOnboardingBrowserFailure); }
    finally { ctx.onboarding.endTransition(operationId); }
  }
  return withProfileLock(ctx.machineRoot, () => {
    const pending = requireOnboarding(ctx, token, operationId);
    if (pending.onboarding === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    if (pending.onboarding.finish === undefined) {
      const candidate: SignUpOperation = { ...pending, phase: "publishing", onboarding: { ...pending.onboarding,
        finish: { finishId: randomUUID(), finishedAt: IsoInstantSchema.parse((ctx.input.clock ?? systemClock).now().toISOString()) } } };
      ctx.onboarding.verifyProved(signUpDraft(candidate));
      assertFinishedProfileOnboarding(candidate);
      writeOperation(ctx, candidate);
    }
    const operation = requireOnboarding(ctx, token, operationId), session = publishSignUp(ctx, operation);
    ctx.onboardingSessions.delete(token); ctx.completedOnboarding.set(token, { operationId, session });
    return session;
  });
}

function activate(ctx: SessionContext, profileId: string) {
  const epoch = ctx.registry.advanceSession(profileId, "profile-activated");
  ctx.sessions.clear();
  releaseOrdinary(ctx, profileId);
  const currentAdmission = admittedProfile(ctx, profileId);
  currentAdmission.assertWritable();
  return { profileId, epoch, admission: currentAdmission };
}

export function activatePerson(ctx: SessionContext, profileId: string): ActiveProfileSession {
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  const selection = ctx.registry.read(), selected = selection.activeProfileId;
  if (selected !== null && selected !== profileId) throw new Error("profile-session-not-current");
  const row = selection.profiles.find(entry => entry.profileId === profileId);
  if (row?.lifecycle !== "ready" || row.credentialState !== "saved"
    || (row.registration.onboardingCompletion === undefined && !row.registration.workspace)) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  try {
    const active = activate(ctx, profileId);
    const leftover = reenrolmentFor(ctx, profileId);
    if (leftover?.abort !== undefined && leftover.commit === undefined) discardDuoReenrol(ctx, leftover, true);
    storeFor(ctx, profileId).read();
    const token = randomUUID();
    ctx.sessions.set(token, active);
    return { state: "active", token, epoch: active.epoch, profileId };
  } catch (error) {
    ctx.sessions.clear();
    try {
      ctx.registry.advanceSession(selected, "profile-activation-refused");
      if (!hasUnprovedSourceClosure(error)) releaseOrdinary(ctx, profileId);
    } catch (cleanup) { throw new AggregateError([error, cleanup], "profile activation and selection closure failed", { cause: cleanup }); }
    throw error;
  }
}

function settlePublishedRegistration(ctx: SessionContext, row: ProfileRegistryRow): boolean {
  const pending = readOperations(ctx).filter((entry): entry is SignUpOperation => entry.kind === "sign-up");
  const [operation] = pending;
  if (operation === undefined) return true;
  if (pending.length !== 1 || operation.profileId !== row.profileId) return false;
  if (operation.workspace) settleSignUp(ctx, operation);
  else {
    assertPublishedFinish(operation, row.registration);
    releaseOrdinary(ctx, row.profileId);
    deleteOperation(ctx, operation.operationId);
  }
  return true;
}

function admitExistingProfile(ctx: SessionContext, row: ProfileRegistryRow): ActiveProfileSession | ProfileRefusal | ProfileCancelling {
  const selection = ctx.registry.read();
  if (selection.activeProfileId !== null && selection.activeProfileId !== row.profileId) return refusal("PROFILE_TRANSITION_BLOCKED");
  if (row.credentialState !== "saved") return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  if (!settlePublishedRegistration(ctx, row)) return refusal("PROFILE_TRANSITION_BLOCKED");
  const closure = ctx.input.sessionChange?.(row.profileId);
  if (closure !== undefined && closure.state !== "closed") return closure;
  ctx.admission.assertWritable();
  if (ctx.registry.read().profiles.some((entry) => entry.profileId !== row.profileId && entry.lifecycle === "cancelling")) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  if (readOperations(ctx).some((entry) => entry.kind === "logout" && entry.profileId !== row.profileId && entry.phase !== "complete")) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  try { return activatePerson(ctx, row.profileId); }
  catch (error) {
    if (error instanceof ProfileSessionRefusedError && error.code === "PROFILE_AUTHORITY_UNAVAILABLE" && !hasUnprovedSourceClosure(error)) return refusal(error.code);
    throw error;
  }
}

function admitReadyPerson(ctx: SessionContext, row: ProfileRegistryRow) {
  if (row.registration.onboardingCompletion === undefined && !row.registration.workspace) return refusal("PROFILE_TRANSITION_BLOCKED");
  const pending = openLogout(ctx, row.profileId);
  if (row.lifecycle === "cancelling" || pending !== undefined) return cancelling(pending?.operationId);
  return admitExistingProfile(ctx, row);
}

function createWorkspace(ctx: SessionContext, at: ReturnType<typeof IsoInstantSchema.parse>) {
  const pending = readOperations(ctx).filter(entry => entry.kind !== "logout" || entry.phase !== "complete");
  const [prior] = pending;
  if (ctx.registry.read().activeProfileId !== null || pending.length > 1 || prior !== undefined && (prior.kind !== "sign-up" || !prior.workspace)) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  let operation = prior ?? ctx.admission.machine.beginProfileSignUp({
    workspace: true, createdAt: at, commandFingerprint: randomBytes(32).toString("hex"),
  });
  if (operation.phase === "applying") {
    ctx.registry.ensureRoot(operation.profileId);
    operation = initializeSignUpCredentials(ctx.admission, admittedProfile(ctx, operation.profileId), operation);
    writeOperation(ctx, operation);
  }
  return activatePerson(ctx, settleSignUp(ctx, operation));
}

export function initializeSignUpCredentials(machine: RuntimeAdmission, profile: RuntimeAdmission, operation: SignUpOperation): SignUpOperation {
  const initial = initialDocument();
  initializeCanonicalCredentials(machine, profile, operation, { revision: initial.record.revision, value: initial });
  return { ...operation, credentials: { ...operation.credentials, phase: "ready", protectedRevision: initial.record.revision } };
}

export function openInstallationPerson(ctx: SessionContext, fields: { readonly at: string; readonly createWorkspace?: boolean }): ActiveProfileSession | ProfileRefusal | ProfileCancelling {
  const at = IsoInstantSchema.parse(fields.at);
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => {
    assertErasureSettled(ctx);
    const { profiles } = ctx.registry.read(), severalPeople = multiplePeopleRefusal(profiles);
    if (severalPeople !== undefined) return severalPeople;
    if (profiles.length > 1) return refusal("PROFILE_TRANSITION_BLOCKED");
    const row = profiles.at(0);
    if (row === undefined && fields.createWorkspace) return createWorkspace(ctx, at);
    return row === undefined ? refusal("PROFILE_AUTHORITY_UNAVAILABLE") : admitReadyPerson(ctx, row);
  });
}
