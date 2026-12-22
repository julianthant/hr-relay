import type { DraftDuoAttempt, DraftDuoCapability, DraftDuoBrowserOwner, ProfileOnboardingDuoProvider, DraftDuoObservedContext } from "./onboarding-duo.js";
import type { OnboardingContext, DuoDraft } from "./profile-onboarding.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { type SignUpDuoAttempt, ProfileOnboardingDuoFailureSchema } from "../../models/profiles/profile.js";
import { DuoEnrollmentScopeSchema } from "../../models/config/duo-credential-store.js";
import { z } from "zod";

export type Lease = { revoked: boolean; closed: boolean; opening: boolean; attempt: DraftDuoAttempt; browserGeneration?: number; browserClosureProved?: true; receiptPending?: true; capability?: DraftDuoCapability };

export function retainCustody(ctx: OnboardingContext, error: unknown, attempt?: DraftDuoAttempt) {
  const lease = attempt === undefined ? undefined : ctx.leases.get(attempt.attemptId);
  if (!ctx.retainedFailures.some(entry => entry.error === error)) ctx.retainedFailures.push({ error, lease });
}

export function assertCustody(ctx: OnboardingContext) {
  const pending = ctx.retainedFailures.filter(entry => entry.lease?.browserClosureProved !== true || hasUnprovedSourceClosure(entry.error)).map(entry => entry.error);
  if (pending.length) throw new AggregateError(pending, "profile-onboarding-custody-unproved");
}

export function recoveredLeases(ctx: OnboardingContext, browser: DraftDuoBrowserOwner, generation: number) {
  return [...ctx.leases.values()].filter(lease => lease.browserGeneration === generation && lease.attempt.operationId === browser.operationId
    && lease.attempt.profileId === browser.profileId && lease.attempt.accountId === browser.accountId && lease.attempt.generation === browser.generation);
}

export function settleCustody(recovered: readonly Lease[]): void {
  for (const lease of recovered) lease.browserClosureProved = true;
}

export function evictSettled(ctx: OnboardingContext, operationId: string): void {
  const receiptClosed = new Set(ctx.input.read(operationId).attempts.filter(entry => entry.providerClosedAt !== undefined).map(entry => entry.attemptId));
  for (const [attemptId, lease] of ctx.leases) {
    if (lease.attempt.operationId !== operationId || !lease.closed || lease.opening || !receiptClosed.has(attemptId)) continue;
    const failures = ctx.retainedFailures.filter(entry => entry.lease === lease);
    if (failures.some(entry => lease.browserClosureProved !== true || hasUnprovedSourceClosure(entry.error))) continue;
    ctx.leases.delete(attemptId);
    for (const entry of failures) ctx.retainedFailures.splice(ctx.retainedFailures.indexOf(entry), 1);
  }
}

export function assertBrowserAvailable(ctx: OnboardingContext, operationId: string) { const hold = ctx.browserHolds.get(operationId); if (hold) throw hold; }

export function retainBrowserHold(ctx: OnboardingContext, operationId: string, cause?: unknown) {
  const previous = ctx.browserHolds.get(operationId);
  const hold = new ProfileSessionRefusedError("BROWSER_CLOSURE_UNPROVED", { cause: previous === undefined ? cause : new AggregateError([previous, cause], "onboarding-browser-recovery-unproved") }); ctx.browserHolds.set(operationId, hold); return hold;
}

export async function showOwnedBrowser(ctx: OnboardingContext, provider: ProfileOnboardingDuoProvider, browser: DraftDuoBrowserOwner): Promise<void> {
  try { await provider.showBrowser(browser); }
  catch (cause) {
    if (hasUnprovedSourceClosure(cause)) throw retainBrowserHold(ctx, browser.operationId, cause);
    const state = provider.browserState?.(browser.operationId);
    if (state?.state === "failed") throw new ProfileSessionRefusedError(state.code, { cause });
    throw cause;
  }
  browser.assertCurrent();
}

export function unavailable(): never { throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE"); }

export function settledState(draft: DuoDraft) { return draft.settle === "confirm" ? "ready" as const : "staged" as const; }

function current(ctx: OnboardingContext, attempt: DraftDuoAttempt): { draft: DuoDraft; receipt: SignUpDuoAttempt } {
  const lease = ctx.leases.get(attempt.attemptId), draft = ctx.input.read(attempt.operationId);
  const receipt = draft.attempts.find(entry => entry.attemptId === attempt.attemptId);
  if (draft.aborted || lease === undefined || lease.revoked || draft.profileId !== attempt.profileId || draft.accountId !== attempt.accountId
    || draft.generation !== attempt.generation || receipt === undefined || receipt.generation !== draft.generation
    || receipt.method !== attempt.method || receipt.state !== "pending" && receipt.state !== "complete"
    || Date.parse(attempt.expiresAt) <= ctx.input.clock.nowMs()) return unavailable();
  return { draft, receipt };
}

export function updateAttempt<T>(ctx: OnboardingContext, attempt: DraftDuoAttempt, change: (draft: DuoDraft, receipt: SignUpDuoAttempt) => Readonly<{ receipt: SignUpDuoAttempt; result: T }>): T {
  current(ctx, attempt);
  return ctx.input.update(attempt.operationId, draft => {
    const receipt = draft.attempts.find(entry => entry.attemptId === attempt.attemptId);
    if (draft.generation !== attempt.generation || receipt === undefined) return unavailable();
    const outcome = change(draft, receipt);
    return { attempts: draft.attempts.map(entry => entry.attemptId === attempt.attemptId ? outcome.receipt : entry), result: outcome.result };
  });
}

function completeIfProved(receipt: SignUpDuoAttempt): SignUpDuoAttempt {
  if (receipt.ceremony === undefined || receipt.scope === undefined) return receipt;
  if (receipt.portal !== undefined && receipt.ceremony.credentialId !== receipt.portal.credentialId) return unavailable();
  if (receipt.operatorConfirmedAt === undefined && receipt.portal === undefined) return receipt;
  return { ...receipt, state: "complete" };
}

function provedComplete(ctx: OnboardingContext, draft: DuoDraft, receipt: SignUpDuoAttempt): boolean {
  return receipt.state === "complete" && completeIfProved(receipt).state === "complete"
    && receipt.scope !== undefined && ctx.input.store(draft).readForScope(receipt.scope)
      .some(entry => entry.credentialId === receipt.ceremony?.credentialId && entry.state === settledState(draft));
}

export function settleAttempt(ctx: OnboardingContext, attempt: DraftDuoAttempt): void {
  const { draft, receipt } = current(ctx, attempt), completed = completeIfProved(receipt);
  if (completed.state !== "complete") return;
  if (receipt.scope === undefined) return unavailable();
  const store = ctx.input.store(draft), credential = store.readForScope(receipt.scope).find(entry => entry.credentialId === receipt.ceremony?.credentialId);
  if (credential?.state === "pending") {
    if (draft.settle === "confirm") store.confirm(credential.credentialId, receipt.scope);
    else store.stage(credential.credentialId, receipt.scope);
  } else if (credential?.state !== settledState(draft)) return unavailable();
  updateAttempt(ctx, attempt, (_draft, latest) => ({ receipt: completeIfProved(latest), result: undefined }));
}

export async function reportFailure(ctx: OnboardingContext, attempt: DraftDuoAttempt, error: Error): Promise<void> {
  const failure = ProfileOnboardingDuoFailureSchema.parse(ctx.input.failureDiagnostic(error)), kind = failure.kind;
  let complete = false;
  try {
    const recorded = ctx.input.update(attempt.operationId, draft => {
      const receipt = draft.attempts.find(entry => entry.attemptId === attempt.attemptId);
      if (draft.generation !== attempt.generation || receipt === undefined) return unavailable();
      complete = provedComplete(ctx, draft, receipt);
      if (complete) return { attempts: draft.attempts, result: false };
      return { attempts: draft.attempts.map(entry => entry.attemptId === attempt.attemptId
        ? { ...entry, failure: entry.failure ?? failure, state: kind === "unknown" ? "unknown" as const : "closed" as const } : entry), result: receipt.failure === undefined };
    });
    if (kind === "unknown" && !complete) retainCustody(ctx, error, attempt);
    if (recorded) ctx.input.onFailure(attempt, failure);
  } catch (failure) { retainCustody(ctx, error); retainCustody(ctx, failure); throw new AggregateError([error, failure], "profile-onboarding-failure-retention-unproved", { cause: failure }); }
  const lease = ctx.leases.get(attempt.attemptId); if (lease !== undefined) lease.revoked = true;
}

export async function bind(ctx: OnboardingContext, attempt: DraftDuoAttempt, observed: DraftDuoObservedContext): Promise<DraftDuoCapability> {
  if (current(ctx, attempt).receipt.scope !== undefined) return unavailable();
  const scope = DuoEnrollmentScopeSchema.parse({ armId: attempt.attemptId, contextId: observed.contextId, tabId: observed.tabId,
    accountId: attempt.accountId, origin: observed.origin, rpId: observed.rpId,
    armedAt: new Date(Date.parse(attempt.expiresAt) - 600_000).toISOString(), expiresAt: attempt.expiresAt });
  const origin = new URL(scope.origin);
  if (scope.rpId !== "duosecurity.com" || origin.hostname !== scope.rpId && !origin.hostname.endsWith(`.${scope.rpId}`)) return unavailable();
  const { verifiedUniversityPrincipal } = observed;
  const assertPrincipal = () => ctx.input.assertEnrollmentPrincipal?.(attempt, verifiedUniversityPrincipal);
  updateAttempt(ctx, attempt, (_draft, prior) => {
    assertPrincipal();
    return { receipt: { ...prior, scope }, result: undefined };
  });
  const assertCurrent = () => { const latest = current(ctx, attempt).receipt;
    if (JSON.stringify(latest.scope) !== JSON.stringify(scope)) return unavailable();
    assertPrincipal();
  };
  const capability: DraftDuoCapability = Object.freeze<DraftDuoCapability>({ attempt, scope, assertCurrent,
    async persistPending(credential) {
      assertCurrent();
      const latest = current(ctx, attempt).draft;
      const store = ctx.input.store(latest);
      if (store.readForScope(scope).length !== 0) return unavailable();
      const result = store.enroll({ credentialId: credential.credentialId, scope, ...(latest.settle === "stage" ? { reenrol: true as const } : {}),
        privateKeyPkcs8: credential.privateKeyPkcs8, publicKeySpki: credential.publicKeySpki,
        authenticator: { ...(credential.userHandle === undefined ? {} : { userHandle: credential.userHandle }),
          transport: credential.transport, isResidentCredential: credential.isResidentCredential } });
      assertCurrent(); return { revision: result.revision };
    },
    async signAssertion(request) { assertCurrent(); if (request.requestId === attempt.attemptId) return unavailable();
      const { draft } = current(ctx, attempt), store = ctx.input.store(draft);
      const result = await (draft.settle === "confirm" ? store.signForScope(request, scope) : store.signStagedForScope(request, scope));
      assertCurrent(); return result;
    },
    async recordCeremony(proof) {
      assertCurrent(); z.string().min(1).parse(proof.credentialId); z.string().min(1).parse(proof.requestId);
      updateAttempt(ctx, attempt, (_latest, prior) => {
        if (prior.ceremony !== undefined && JSON.stringify(prior.ceremony) !== JSON.stringify(proof)) return unavailable();
        return { receipt: { ...prior, ceremony: proof }, result: undefined };
      });
      settleAttempt(ctx, attempt);
    },
    recordPortalAcceptance: portalAcceptance(ctx, attempt, scope, assertCurrent),
    retainUnknown: retainUnknown.bind(null, ctx, attempt),
  });
  const lease = ctx.leases.get(attempt.attemptId); if (lease === undefined || lease.revoked) return unavailable();
  lease.capability = capability;
  return capability;
}

function portalAcceptance(ctx: OnboardingContext, attempt: DraftDuoAttempt, scope: DraftDuoCapability["scope"], assertCurrent: () => void): DraftDuoCapability["recordPortalAcceptance"] {
  return async function recordPortalAcceptance(proof) {
      assertCurrent(); z.string().min(1).parse(proof.credentialId); z.string().min(1).parse(proof.requestId);
      const { name, ...receipt } = proof;
      if (name !== undefined) {
        const { draft, receipt: prior } = current(ctx, attempt);
        if (receipt.acceptance !== "portal-accepted" || prior.ceremony?.credentialId !== receipt.credentialId
          || prior.ceremony.requestId !== receipt.requestId) return unavailable();
        ctx.input.store(draft).recordEnrollmentName(receipt.credentialId, scope, name);
        if (prior.portal?.acceptance === "exact-credential-request") return;
      }
      updateAttempt(ctx, attempt, (_latest, prior) => {
        if (prior.portal !== undefined && JSON.stringify(prior.portal) !== JSON.stringify(receipt)) return unavailable();
        return { receipt: { ...prior, portal: receipt }, result: undefined };
      });
      settleAttempt(ctx, attempt);
    };
}

async function retainUnknown(ctx: OnboardingContext, attempt: DraftDuoAttempt, diagnostic: Parameters<DraftDuoCapability["retainUnknown"]>[0]): Promise<void> {
  const failure = ProfileOnboardingDuoFailureSchema.parse(diagnostic);
  const retained = ctx.input.update(attempt.operationId, draft => {
    if (draft.generation !== attempt.generation || !draft.attempts.some(entry => entry.attemptId === attempt.attemptId)) return unavailable();
    const receipt = draft.attempts.find(entry => entry.attemptId === attempt.attemptId);
    if (receipt !== undefined && provedComplete(ctx, draft, receipt)) return { attempts: draft.attempts, result: false };
    return { attempts: draft.attempts.map(entry => entry.attemptId === attempt.attemptId
      ? { ...entry, failure: entry.failure ?? failure, state: "unknown" as const } : entry), result: receipt?.failure === undefined };
  });
  if (retained) ctx.input.onFailure(attempt, failure);
  const lease = ctx.leases.get(attempt.attemptId); if (lease !== undefined) lease.revoked = true;
}
