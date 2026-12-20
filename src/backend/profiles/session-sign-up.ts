import type { SessionContext } from "./session-context.js";
import { type SignUpOperation, readyPeople, deriveProfileNames, ProfileNameValidationError, assertFinishedProfileOnboarding } from "../../models/profiles/profile.js";
import type { ActiveProfileSession, OnboardingProfileSession, ProfileRefusal } from "./profile-session.js";
import { admitSignedIn } from "./session-login.js";
import { settleSignUp, issueOnboardingSession, requireOnboardingSession, requireOnboarding, onboardingState, signUpDraft } from "./session-drafts.js";
import { readOperations, refusal, admittedProfile, writeOperation, storeFor, deleteOperation, retainOnboardingBrowserFailure, releaseOrdinary, requireSession } from "./session-authority.js";
import { ProtectedValueSchemas, ProtectedSettingsApplyInputSchema, PROTECTED_SETTINGS_SCHEMA_HASH } from "../../models/config/protected-settings.js";
import { z } from "zod";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { initialDocument, CredentialStoreCommitUncertainError } from "../storage/configuration/credential-store.js";
import { initializeCanonicalCredentials, eraseCanonicalDraftCredentials, captureCanonicalDraftErasure } from "../storage/configuration/canonical-credential-store.js";
import { withProfileLock } from "./registry.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { randomUUID } from "node:crypto";
import type { ProfileOnboardingState, ProfileOnboardingMethod } from "../../models/profiles/public-profile.js";
import { systemClock } from "../../rules/time/clock.js";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

function publishSignUp(ctx: SessionContext, operation: SignUpOperation): ActiveProfileSession { return admitSignedIn(ctx, settleSignUp(ctx, operation)); }

type SignUpFields = {
  readonly firstName: string;
  readonly lastName: string;
  readonly email?: string;
  readonly password?: string;
  readonly ucpathUsername?: string;
  readonly ucpathPassword?: string;
  readonly createdAt: string;
};

function registrationFields(ctx: SessionContext, fields: SignUpFields) {
  if (fields.email === undefined && fields.password === undefined) return { emailKey: null };
  if (!fields.email || !fields.password) return refusal("PROFILE_SIGN_IN_REFUSED");
  const identified = ctx.verifiers.identify(fields.email);
  if (identified !== "unknown" && ctx.registry.read().profiles.some(row => row.profileId === identified.profileId)) return refusal("PROFILE_OTHER_EMAIL");
  const { emailKey, salt, passwordVerifier } = ctx.verifiers.derive(fields.email, fields.password);
  return { emailKey, relay: { email: fields.email, salt, passwordVerifier } };
}

function setupConflict(ctx: SessionContext, firstRun: boolean) {
  const selection = ctx.registry.read(), operations = readOperations(ctx);
  const draft = operations.find(entry => entry.kind === "sign-up");
  if (draft !== undefined && (firstRun || draft.emailKey === null)) return refusal("PROFILE_ALREADY_SET_UP");
  if (readyPeople(selection.profiles).some(row => firstRun || row.relayEmail === undefined && !ctx.verifiers.has(row.profileId))) return refusal("PROFILE_ALREADY_SET_UP");
  if (selection.profiles.some(row => row.lifecycle === "cancelling") || operations.some(entry => entry.kind === "logout" && entry.phase !== "complete")) return refusal("PROFILE_LOGOUT_INCOMPLETE");
  if (selection.activeProfileId !== null) return refusal("PROFILE_SIGN_UP_OTHER_SIGNED_IN");
  return draft === undefined ? undefined : refusal("PROFILE_TRANSITION_BLOCKED");
}

function signUpLocked(ctx: SessionContext, fields: SignUpFields, names: ReturnType<typeof deriveProfileNames>, firstRun: boolean): OnboardingProfileSession | ProfileRefusal {
  ctx.admission.assertWritable();
  const conflict = setupConflict(ctx, firstRun || fields.email === undefined);
  if (conflict !== undefined) return conflict;
  const username = ProtectedValueSchemas.ucpathUserId.safeParse(fields.ucpathUsername);
  const password = ProtectedValueSchemas.ucpathPassword.safeParse(fields.ucpathPassword);
  if (!username.success || !password.success || !z.email().safeParse(username.data.trim()).success || !/@ucsd\.edu$/iu.test(username.data.trim())) {
    return refusal("PROFILE_SIGN_IN_REFUSED");
  }
  const registration = registrationFields(ctx, fields);
  if ("state" in registration) return registration;
  const operation = ctx.admission.machine.beginProfileSignUp({
    ...registration,
    firstName: names.firstName, lastName: names.lastName, createdAt: IsoInstantSchema.parse(fields.createdAt), commandFingerprint: "a".repeat(64),
  });
  return initializeSignUp(ctx, operation, names, { username: username.data, password: password.data });
}

function initializeSignUp(ctx: SessionContext, operation: SignUpOperation, names: ReturnType<typeof deriveProfileNames>, credentials: { username: string; password: string }): OnboardingProfileSession | ProfileRefusal {
  if (operation.onboarding === undefined || operation.phase !== "applying" && !(operation.phase === "publishing" && operation.onboarding.finish !== undefined)) return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  if (operation.onboarding.abort !== undefined) return refusal("PROFILE_TRANSITION_BLOCKED");
  if (operation.firstName !== names.firstName || operation.lastName !== names.lastName) return refusal("PROFILE_SIGN_IN_REFUSED");
  ctx.registry.ensureRoot(operation.profileId);
  const profile = admittedProfile(ctx, operation.profileId), initial = initialDocument();
  initializeCanonicalCredentials(ctx.admission, profile, operation, { revision: initial.record.revision, value: initial });
  if (operation.credentials.phase !== "ready") {
    operation = { ...operation, credentials: { ...operation.credentials, phase: "ready", protectedRevision: initial.record.revision } };
    writeOperation(ctx, operation);
  }
  return saveSignUp(ctx, operation, storeFor(ctx, operation.profileId, profile), credentials);
}

function saveSignUp(ctx: SessionContext, operation: SignUpOperation, store: ReturnType<typeof storeFor>, credentials: { username: string; password: string }): OnboardingProfileSession | ProfileRefusal {
  operation = readOperations(ctx).find((entry): entry is SignUpOperation => entry.kind === "sign-up" && entry.operationId === operation?.operationId) ?? operation;
  let revision = operation.expectedRevision;
  if (revision === undefined) {
    revision = store.read().revision;
    operation = { ...operation, expectedRevision: revision };
    writeOperation(ctx, operation);
  }
  if (!store.ownsCommandId(operation.commandId)) {
    try {
      const applied = store.apply(ProtectedSettingsApplyInputSchema.parse({
        commandId: operation.commandId,
        commandFingerprint: operation.commandFingerprint,
        expectedRevision: revision,
        protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
        writeId: operation.writeId,
        updatedAt: operation.createdAt,
        entries: {
          ucpathUserId: { set: credentials.username },
          ucpathPassword: { set: credentials.password },
        },
      }));
      if (applied.state !== "applied" && !store.ownsCommandId(operation.commandId)) {
        deleteOperation(ctx, operation.operationId);
        discardUnpublished(ctx, operation.profileId);
        return refusal("PROFILE_SIGN_IN_REFUSED");
      }
    } catch (error) {
      if (!(error instanceof CredentialStoreCommitUncertainError)) throw error;
      if (!store.ownsCommandId(operation.commandId)) return refusal("PROFILE_SIGN_IN_REFUSED");
    }
  }
  if (store.ownsCommandId(operation.commandId)) {
    const current = store.read().entries;
    const same = current.ucpathUserId?.value === credentials.username
      && current.ucpathPassword?.value === credentials.password;
    if (!same) return refusal("PROFILE_SIGN_IN_REFUSED");
  }
  return issueOnboardingSession(ctx, operation);
}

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

export function signUp(ctx: SessionContext, fields: SignUpFields, firstRun = false): OnboardingProfileSession | ProfileRefusal {
  let names: ReturnType<typeof deriveProfileNames>;
  try {
    names = deriveProfileNames(fields.firstName, fields.lastName);
  } catch (error) {
    if (error instanceof ProfileNameValidationError) return refusal("PROFILE_NAME_REFUSED");
    throw error;
  }
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => signUpLocked(ctx, fields, names, firstRun));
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

function discardUnpublished(ctx: SessionContext, profileId: string): void {
  const root = ctx.registry.profileRoot(profileId);
  if (!existsSync(join(root, "credentials", "protected.json"))) rmSync(root, { recursive: true, force: true });
}
