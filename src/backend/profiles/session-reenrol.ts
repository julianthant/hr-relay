import type { SessionContext } from "./session-context.js";
import { requireSession, writeOperation, retainOnboardingBrowserFailure, storeFor } from "./session-authority.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { duoStore, publishDuoCommit, abandonDuoReenrol, prepareDuoReenrolCommit, reconcileDuoReenrolCommit } from "./session-duo-commit.js";
import type { DuoKeyChange } from "../../models/config/duo-credential-store.js";
import type { DuoKeyChangeResult, DuoReenrolState, ProfileOnboardingMethod } from "../../models/profiles/public-profile.js";
import { withProfileLock } from "./registry.js";
import { reenrolmentFor, reenrolState, requireReenrol, registeredReenrol, universityRevision } from "./session-drafts.js";
import { DuoCredentialError } from "../storage/configuration/duo-credential-store.js";
import { DuoReenrolOperationSchema, type DuoReenrolOperation } from "../../models/profiles/profile.js";
import { randomUUID } from "node:crypto";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { systemClock } from "../../rules/time/clock.js";
import type { ActiveProfileSession } from "./profile-session.js";

export function readDuoKeys(ctx: SessionContext, token: string) {
  const session = requireSession(ctx, token);
  if ("state" in session) throw new ProfileSessionRefusedError(session.code);
  return duoStore(ctx, session.profileId).readSettings();
}

export function changeDuoKey(ctx: SessionContext, token: string, change: DuoKeyChange): DuoKeyChangeResult {
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => {
    const session = requireSession(ctx, token);
    if ("state" in session) return { state: "refused", code: session.code };
    if (reenrolmentFor(ctx, session.profileId) !== undefined) return { state: "refused", code: "PROFILE_DUO_REENROL_OPEN" };
    const store = duoStore(ctx, session.profileId);
    let outcome: ReturnType<typeof store.changeKey>;
    try {
      outcome = store.changeKey(change);
    } catch (error) {
      if (error instanceof DuoCredentialError && (error.code === "DUO_CREDENTIAL_CONFLICT" || error.code === "DUO_CREDENTIAL_BUSY")) {
        return { state: "refused", code: error.code };
      }
      throw error;
    }
    return outcome === "name-in-use" ? { state: "name-in-use" } : { state: "changed", snapshot: store.readSettings() };
  });
}

function cancellationState(ctx: SessionContext, operation: DuoReenrolOperation): DuoReenrolState {
  if (duoStore(ctx, operation.profileId).readSettings().keys.length > 0) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  return reenrolState(ctx, operation, true);
}

function resumeDuoDraft(ctx: SessionContext, token: string, open: DuoReenrolOperation, epoch: number): DuoReenrolState {
  const { first, operationId } = open;
  if (!first) return reenrolState(ctx, requireReenrol(ctx, token, operationId, open.abort ? "inspect" : "continue").operation);
  if (first.epoch < epoch) return cancellationState(ctx, requireReenrol(ctx, token, operationId, "cancel").operation);
  const { operation } = requireReenrol(ctx, token, operationId, "inspect");
  if (first.protectedRevision !== storeFor(ctx, operation.profileId).read().revision) {
    return cancellationState(ctx, operation);
  }
  return reenrolState(ctx, open.abort ? operation : requireReenrol(ctx, token, operationId).operation);
}

export function beginDuoReenrol(ctx: SessionContext, token: string): DuoReenrolState {
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => {
    const session = requireSession(ctx, token);
    if ("state" in session) throw new ProfileSessionRefusedError(session.code);
    const open = reenrolmentFor(ctx, session.profileId);
    if (open !== undefined) return resumeDuoDraft(ctx, token, open, session.epoch);
    const row = ctx.registry.read().profiles.find(entry => entry.profileId === session.profileId);
    const operationId = randomUUID();
    const first = row?.registration.workspace && row.duoState === "not-set-up"
      ? { operationId, epoch: session.epoch, protectedRevision: universityRevision(ctx, session.profileId) } : undefined;
    if (first === undefined ? row?.duoState !== "ready" : !duoStore(ctx, session.profileId).canEnrollFirst()) {
      throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    }
    const operation = DuoReenrolOperationSchema.parse({ schemaVersion: 1, kind: "duo-reenrol", operationId, profileId: session.profileId,
      ...(first === undefined ? {} : { first }),
      createdAt: IsoInstantSchema.parse((ctx.input.clock ?? systemClock).now().toISOString()), draft: { accountId: randomUUID(), generation: 1, attempts: [] } });
    writeOperation(ctx, operation);
    return reenrolState(ctx, operation);
  });
}

export function readDuoReenrol(ctx: SessionContext, token: string, operationId: string): DuoReenrolState {
  return withProfileLock(ctx.machineRoot, () => {
    const { operation } = requireReenrol(ctx, token, operationId, "inspect");
    if (operation.first && operation.first.protectedRevision !== storeFor(ctx, operation.profileId).read().revision) {
      return cancellationState(ctx, operation);
    }
    return reenrolState(ctx, operation);
  });
}

export async function showDuoReenrolBrowser(ctx: SessionContext, token: string, operationId: string): Promise<DuoReenrolState> {
  requireReenrol(ctx, token, operationId);
  await ctx.onboarding.showBrowser(operationId).catch(retainOnboardingBrowserFailure);
  return reenrolState(ctx, requireReenrol(ctx, token, operationId).operation);
}

export async function reopenDuoReenrolBrowser(ctx: SessionContext, token: string, operationId: string, generation: number): Promise<DuoReenrolState> {
  requireReenrol(ctx, token, operationId);
  await ctx.onboarding.reopenBrowser(operationId, generation);
  return reenrolState(ctx, requireReenrol(ctx, token, operationId).operation);
}

export async function openDuoReenrolPortal(ctx: SessionContext, token: string, operationId: string): Promise<DuoReenrolState> {
  requireReenrol(ctx, token, operationId);
  await ctx.onboarding.openPortal(operationId).catch(retainOnboardingBrowserFailure);
  return reenrolState(ctx, requireReenrol(ctx, token, operationId).operation);
}

export async function startDuoReenrol(ctx: SessionContext, token: string, operationId: string, method: ProfileOnboardingMethod): Promise<DuoReenrolState> {
  withProfileLock(ctx.machineRoot, () => requireReenrol(ctx, token, operationId));
  await ctx.onboarding.start(operationId, method).catch(retainOnboardingBrowserFailure);
  return reenrolState(ctx, requireReenrol(ctx, token, operationId).operation);
}

export function confirmDuoReenrol(ctx: SessionContext, { token, operationId, method, attemptId }: {
  token: string, operationId: string, method: ProfileOnboardingMethod, attemptId: string }): DuoReenrolState {
  withProfileLock(ctx.machineRoot, () => requireReenrol(ctx, token, operationId));
  ctx.onboarding.confirm(operationId, method, attemptId);
  return reenrolState(ctx, requireReenrol(ctx, token, operationId).operation);
}

export async function cancelDuoReenrolAttempt(ctx: SessionContext, { token, operationId, method, attemptId }: {
  token: string, operationId: string, method: ProfileOnboardingMethod, attemptId: string }): Promise<DuoReenrolState> {
  withProfileLock(ctx.machineRoot, () => requireReenrol(ctx, token, operationId));
  await ctx.onboarding.cancelAttempt(operationId, method, attemptId).catch(retainOnboardingBrowserFailure);
  return reenrolState(ctx, requireReenrol(ctx, token, operationId).operation);
}

export async function cancelDuoReenrol(ctx: SessionContext, token: string, operationId: string): Promise<ActiveProfileSession> {
  const { session } = requireReenrol(ctx, token, operationId, "cancel");
  await abandonDuoReenrol(ctx, operationId, () => requireReenrol(ctx, token, operationId, "cancel").operation);
  return { state: "active", token, epoch: session.epoch, profileId: session.profileId };
}

export async function closeDuoReenrol(ctx: SessionContext, profileId: string, expectedEpoch?: number): Promise<void> {
  const assertRegisteredSelection = () => {
    const registry = ctx.registry.read();
    if (!registry.profiles.some(row => row.profileId === profileId)
      || (expectedEpoch !== undefined && (registry.activeProfileId !== profileId || registry.sessionGeneration !== expectedEpoch))) {
      throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    }
  };
  const operation = withProfileLock(ctx.machineRoot, () => {
    assertRegisteredSelection();
    return reenrolmentFor(ctx, profileId);
  });
  if (operation === undefined) return;
  const authorize = () => {
    if (expectedEpoch !== undefined) assertRegisteredSelection();
    const current = registeredReenrol(ctx, operation.operationId);
    if (current.profileId !== profileId) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    return current;
  };
  await abandonDuoReenrol(ctx, operation.operationId, authorize);
}

export async function commitDuoReenrol(ctx: SessionContext, token: string, operationId: string): Promise<ActiveProfileSession> {
  const { session: initial, operation: draft } = requireReenrol(ctx, token, operationId), fence = ctx.input.idleFence;
  ctx.onboarding.assertBrowserAvailable(operationId);
  if (fence === undefined || reenrolState(ctx, draft).step !== "ready") throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  withProfileLock(ctx.machineRoot, () => fence.withIdleProfile(initial.profileId, () => undefined));
  ctx.onboarding.beginTransition(operationId);
  try { await ctx.onboarding.drain(operationId).catch(retainOnboardingBrowserFailure); }
  finally { ctx.onboarding.endTransition(operationId); }
  return withProfileLock(ctx.machineRoot, () => {
    const { session, operation } = requireReenrol(ctx, token, operationId), profileId = session.profileId;
    const intent = prepareDuoReenrolCommit(ctx, operation);
    try { fence.withIdleProfile(profileId, () => { ctx.commitHolds.add(profileId); }); }
    catch (error) { ctx.commitHolds.delete(profileId); throw error; }
    try {
      writeOperation(ctx, { ...operation, commit: intent });
      publishDuoCommit(ctx, operation, intent);
    } catch (error) { reconcileDuoReenrolCommit(ctx, { profileId, operationId, intent, failure: error }); }
    ctx.commitHolds.delete(profileId);
    return { state: "active", token, epoch: session.epoch, profileId };
  });
}

export function duoReenrolCommitHeld(ctx: SessionContext, profileId: string): boolean { return ctx.commitHolds.has(profileId); }
