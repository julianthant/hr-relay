import type { SessionContext } from "./session-context.js";
import { type SignUpOperation, assertFinishedProfileOnboarding } from "../../models/profiles/profile.js";
import type { ActiveProfileSession } from "./profile-session.js";
import { activatePerson } from "./session-open.js";
import { settleSignUp, requireOnboardingSession, requireOnboarding, onboardingState, signUpDraft } from "./session-drafts.js";
import { writeOperation, retainOnboardingBrowserFailure, releaseOrdinary, requireSession } from "./session-authority.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { eraseCanonicalDraftCredentials, captureCanonicalDraftErasure } from "../storage/configuration/canonical-credential-store.js";
import { withProfileLock } from "./registry.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { randomUUID } from "node:crypto";
import type { ProfileOnboardingState, ProfileOnboardingMethod } from "../../models/profiles/public-profile.js";
import { systemClock } from "../../rules/time/clock.js";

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
