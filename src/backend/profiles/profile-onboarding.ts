import { type SignUpDuoAttempt, type ProfileOnboardingDuoEvent, assertProvedDuoMethods, type ProfileOnboardingDuoFailure } from "../../models/profiles/profile.js";
import type { DraftDuoBrowserOwner, DraftDuoAttempt, ProfileOnboardingDuoProvider } from "./onboarding-duo.js";
import { unavailable, assertBrowserAvailable, showOwnedBrowser, retainBrowserHold, recoveredLeases, settleCustody, evictSettled, bind, reportFailure, retainCustody, updateAttempt, settleAttempt, assertCustody, settledState, type Lease } from "./onboarding-attempts.js";
import type { ProfileOnboardingMethod, ProfileOnboardingState, DuoReenrolState } from "../../models/profiles/public-profile.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { randomUUID } from "node:crypto";
import type { Clock } from "../../rules/time/clock.js";
import type { createDuoCredentialStore } from "../storage/configuration/duo-credential-store.js";

export function duoAccountMatches(email: string, observed: string): boolean {
  const canonical = email.trim().toLowerCase(), account = observed.trim().toLowerCase();
  const parts = canonical.split("@");
  return parts.length === 2 && parts[0] !== "" && parts[1] === "ucsd.edu"
    && (account === canonical || account === parts[0]);
}

export interface DuoDraft {
  readonly operationId: string;
  readonly profileId: string;
  readonly accountId: string;
  readonly generation: number;
  readonly attempts: readonly SignUpDuoAttempt[];

  readonly sealed: boolean;
  readonly aborted: boolean;

  readonly settle: "confirm" | "stage";
}

function browserOwner(ctx: OnboardingContext, operationId: string): DraftDuoBrowserOwner {
  const existing = ctx.browsers.get(operationId);
  if (existing) { existing.assertCurrent(); return existing; }
  const draft = ctx.input.read(operationId);
  const currentDraft = () => {
    const latest = ctx.input.read(operationId);
    if (latest.profileId !== draft.profileId || latest.accountId !== draft.accountId || latest.generation !== draft.generation
      || latest.aborted || latest.sealed) return unavailable();
    return latest;
  };
  const browser: DraftDuoBrowserOwner = Object.freeze({ operationId, profileId: draft.profileId,
    accountId: draft.accountId, generation: draft.generation,
    assertCurrent() { currentDraft(); },
    readState() { return ctx.input.publicState(currentDraft()); },
    reportEvent(event: ProfileOnboardingDuoEvent) { ctx.input.onEvent(currentDraft(), event); },
    async start(method: ProfileOnboardingMethod) { currentDraft(); await start(ctx, operationId, method); currentDraft(); },
    async cancel(method: ProfileOnboardingMethod, attemptId: string) { currentDraft(); await cancelAttempt(ctx, operationId, method, attemptId); currentDraft(); },
    confirm(method: ProfileOnboardingMethod, attemptId: string) { currentDraft(); confirm(ctx, operationId, method, attemptId); currentDraft(); },
  });
  ctx.browsers.set(operationId, browser); return browser;
}

async function showBrowser(ctx: OnboardingContext, operationId: string): Promise<void> {
  assertBrowserAvailable(ctx, operationId);
  if (ctx.transition !== undefined || ctx.recovery !== undefined) return unavailable();
  if (!ctx.input.provider) return unavailable();
  const browser = browserOwner(ctx, operationId);
  await showOwnedBrowser(ctx, ctx.input.provider, browser);
}

function browserState(ctx: OnboardingContext, operationId: string) { return ctx.input.provider?.browserState?.(operationId) ?? { state: "checking" as const, generation: 0 }; }

function recordRecoveredAttempts(ctx: OnboardingContext, operationId: string, recovered: readonly Lease[]): void {
  ctx.input.update(operationId, draft => ({ attempts: draft.attempts.map(entry => entry.providerClosedAt !== undefined || !recovered.some(lease => lease.attempt.attemptId === entry.attemptId) ? entry : {
    ...entry, state: entry.state === "complete" ? "complete" as const : "unknown" as const,
    providerClosedAt: IsoInstantSchema.parse(ctx.input.clock.now().toISOString()),
  }), result: undefined }));
}

async function reopenBrowser(ctx: OnboardingContext, operationId: string, generation: number): Promise<void> {
  if (ctx.recovery !== undefined) {
    if (ctx.recovery.operationId !== operationId || ctx.recovery.generation !== generation) return unavailable();
    return ctx.recovery.work;
  }
  const provider = ctx.input.provider, recover = provider?.recoverBrowser?.bind(provider);
  if (!provider || !recover || ctx.transition !== undefined) return unavailable();
  const browser = browserOwner(ctx, operationId);
  if (provider.browserState?.(operationId).generation !== generation) return unavailable();
  bindOpeningGeneration(ctx, operationId, generation);
  const work = (async () => {
    try { await recover(browser, generation); }
    catch (cause) {
      retainBrowserHold(ctx, operationId, cause);
      const state = provider.browserState?.(operationId);
      if (state?.state === "failed") throw new ProfileSessionRefusedError(state.code, { cause });
      throw cause;
    }
    browser.assertCurrent();
    const recovered = recoveredLeases(ctx, browser, generation);
    for (const lease of recovered) { lease.revoked = true; lease.closed = true; }
    settleCustody(recovered);
    recordRecoveredAttempts(ctx, operationId, recovered);
    const hold = ctx.browserHolds.get(operationId);
    if (hold && hasUnprovedSourceClosure(hold)) throw hold;
    ctx.browserHolds.delete(operationId);
    evictSettled(ctx, operationId);
    await showOwnedBrowser(ctx, provider, browser);
  })();
  ctx.recovery = { operationId, generation, work };
  try { await work; } finally { if (ctx.recovery?.work === work) ctx.recovery = undefined; }
}

async function openPortal(ctx: OnboardingContext, operationId: string): Promise<void> {
  assertBrowserAvailable(ctx, operationId);
  if (ctx.transition !== undefined || ctx.recovery !== undefined) return unavailable();
  if (!ctx.input.provider) return unavailable();
  const browser = browserOwner(ctx, operationId); await ctx.input.provider.openPortal(browser); browser.assertCurrent();
}

async function start(ctx: OnboardingContext, operationId: string, method: ProfileOnboardingMethod): Promise<void> {
  assertBrowserAvailable(ctx, operationId);
  if (ctx.transition !== undefined || ctx.recovery !== undefined) return unavailable();
  const provider = ctx.input.provider; if (provider === undefined) return unavailable();
  const before = ctx.input.read(operationId);
  const running = (entry: SignUpDuoAttempt) => entry.providerClosedAt === undefined && ctx.leases.has(entry.attemptId) && ctx.leases.get(entry.attemptId)?.closed !== true;
  for (const receipt of before.attempts.filter(entry => entry.generation === before.generation && running(entry))) await cancelAttempt(ctx, operationId, receipt.method, receipt.attemptId);
  const attempt = ctx.input.update(operationId, draft => {
    if (draft.aborted || draft.sealed) return unavailable();
    if (draft.attempts.some(entry => entry.generation === draft.generation && (entry.method === method && entry.state === "complete" || running(entry)))) return unavailable();
    const attempt: DraftDuoAttempt = Object.freeze({ operationId, profileId: draft.profileId, accountId: draft.accountId,
      generation: draft.generation, attemptId: randomUUID(), method, expiresAt: new Date(ctx.input.clock.nowMs() + 600_000).toISOString() });
    return { attempts: [...draft.attempts, {
      attemptId: attempt.attemptId, generation: attempt.generation, method, expiresAt: IsoInstantSchema.parse(attempt.expiresAt), state: "pending" as const }], result: attempt };
  });
  ctx.leases.set(attempt.attemptId, { revoked: false, closed: false, opening: true, attempt });
  try {
    await provider.showBrowser(browserOwner(ctx, operationId));
    finishOpening(ctx, attempt, provider);
    await provider.start(attempt, observed => bind(ctx, attempt, observed), error => reportFailure(ctx, attempt, error)); }
  catch (error) {
    const lease = ctx.leases.get(attempt.attemptId);
    if (lease) lease.opening = false;
    if (lease && lease.browserGeneration === undefined) lease.browserGeneration = provider.browserState?.(operationId).generation;
    if (error instanceof Error) await reportFailure(ctx, attempt, error);
    else { retainCustody(ctx, error, attempt); await reportFailure(ctx, attempt, new Error("profile-onboarding-provider-failure", { cause: error })); }
    try { await cancelAttempt(ctx, operationId, method, attempt.attemptId); }
    catch (cleanup) {
      retainCustody(ctx, error, attempt); retainCustody(ctx, cleanup, attempt);
      throw new AggregateError([error, cleanup], "profile-onboarding-provider-closure-unproved", { cause: cleanup });
    }
    throwStartFailure(ctx, error);
  }
}

function confirm(ctx: OnboardingContext, operationId: string, method: ProfileOnboardingMethod, attemptId: string): void {
  if (ctx.transition !== undefined || ctx.recovery !== undefined) return unavailable();
  const lease = ctx.leases.get(attemptId); if (lease === undefined || lease.attempt.operationId !== operationId || lease.attempt.method !== method) return unavailable();
  lease.capability?.assertCurrent();
  updateAttempt(ctx, lease.attempt, (_draft, receipt) => receipt.ceremony === undefined ? unavailable()
    : { receipt: { ...receipt, operatorConfirmedAt: IsoInstantSchema.parse(ctx.input.clock.now().toISOString()) }, result: undefined });
  settleAttempt(ctx, lease.attempt);
}

async function cancelAttempt(ctx: OnboardingContext, operationId: string, method: ProfileOnboardingMethod, attemptId: string): Promise<void> {
  const provider = ctx.input.provider, draft = ctx.input.read(operationId);
  const receipt = draft.attempts.find(entry => entry.attemptId === attemptId && entry.method === method && entry.generation === draft.generation);
  const lease = ctx.leases.get(attemptId);
  if (provider === undefined || receipt === undefined) return unavailable();

  if (lease === undefined && receipt.providerClosedAt !== undefined) return;
  if (lease?.attempt.operationId !== operationId) return unavailable();
  lease.revoked = true;
  const closure = await provider.cancel(lease.attempt);
  if (closure.state === "closed") lease.closed = true;
  ctx.input.update(operationId, current => {
    if (current.generation !== draft.generation) return unavailable();
    return { attempts: current.attempts.map(entry => {
      if (entry.attemptId !== attemptId) return entry;
      if (closure.state !== "closed") return { ...entry, state: "unknown" as const };
      const providerClosedAt = IsoInstantSchema.parse(ctx.input.clock.now().toISOString());
      if (entry.state === "unknown" || entry.state !== "complete" && entry.scope !== undefined
        && (entry.ceremony !== undefined || ctx.input.store(current).readForScope(entry.scope).length > 0)) return { ...entry, state: "unknown" as const, providerClosedAt };
      return { ...entry, state: entry.state === "complete" ? "complete" as const : "closed" as const, providerClosedAt };
    }), result: undefined };
  });
  if (closure.state !== "closed") return unavailable();
  evictSettled(ctx, operationId);
}

async function drain(ctx: OnboardingContext, operationId: string): Promise<void> {
  assertBrowserAvailable(ctx, operationId);
  if (ctx.recovery !== undefined) return unavailable();
  const draft = ctx.input.read(operationId), provider = ctx.input.provider;

  const pending = draft.attempts.filter(entry => entry.generation === draft.generation && entry.providerClosedAt === undefined);
  if (pending.length > 0 && provider === undefined) return unavailable();

  const attemptFailures: unknown[] = [];
  let attemptsUnproved = false;
  for (const receipt of pending) {
    const lease = ctx.leases.get(receipt.attemptId); if (lease === undefined) return unavailable();
    lease.revoked = true;
    try {
      if (!lease.closed && (await provider!.cancel(lease.attempt)).state !== "closed") {
        attemptsUnproved = true;
        continue;
      }
      recordAttemptClosure(ctx, draft, receipt, lease);
    } catch (error) { attemptFailures.push(error); }
  }
  const browser = ctx.browsers.get(operationId);
  if (browser !== undefined) {
    if (provider === undefined) return unavailable();
    const recovered = recoveredLeases(ctx, browser, provider.browserState?.(operationId).generation ?? -1);
    const closure = await provider.closeBrowser(browser).catch((error: unknown) => {
      throw attemptFailures.length === 0 ? error : new AggregateError([...attemptFailures, error], "profile-onboarding-drain-failed");
    });
    if (closure.state === "uncertain") {
      throw retainBrowserHold(ctx, operationId, attemptFailures.length === 0 ? closure.cause
        : new AggregateError([...attemptFailures, closure.cause], "profile-onboarding-drain-unproved"));
    }
    settleCustody(recovered);
    ctx.browsers.delete(operationId);
  }
  assertAttemptsClosed(attemptFailures, attemptsUnproved);
  assertCustody(ctx);
  evictSettled(ctx, operationId);
}

function recordAttemptClosure(ctx: OnboardingContext, draft: DuoDraft, receipt: SignUpDuoAttempt, lease: Lease): void {
  lease.closed = true;
  lease.receiptPending = true;
  ctx.input.update(draft.operationId, current => {
    if (current.generation !== draft.generation) return unavailable();
    return { attempts: current.attempts.map(entry => entry.attemptId === receipt.attemptId
      ? { ...entry, providerClosedAt: IsoInstantSchema.parse(ctx.input.clock.now().toISOString()) } : entry), result: undefined };
  });
  delete lease.receiptPending;
}

function assertAttemptsClosed(attemptFailures: unknown[], attemptsUnproved: boolean): void {
  if (attemptFailures.length === 1) throw attemptFailures[0];
  if (attemptFailures.length > 1) throw new AggregateError(attemptFailures, "profile-onboarding-attempt-closure-failed");
  if (attemptsUnproved) return unavailable();
}

function recoverClosed(ctx: OnboardingContext, operationId: string): void {
  const draft = ctx.input.read(operationId);
  if (draft.sealed || ctx.browsers.has(operationId) || ctx.leases.size > 0) return unavailable();
  ctx.input.update(operationId, () => ({ attempts: draft.attempts.map(entry => ({ ...entry,
    providerClosedAt: entry.providerClosedAt ?? IsoInstantSchema.parse(ctx.input.clock.now().toISOString()) })), result: undefined }));
}

function assertAbortable(ctx: OnboardingContext, operationId: string): void {
  assertBrowserAvailable(ctx, operationId);
  const draft = ctx.input.read(operationId);
  if (draft.sealed || draft.attempts.some(entry => entry.providerClosedAt === undefined)) return unavailable();
  assertCustody(ctx);
}

function verifyProved(ctx: OnboardingContext, draft: DuoDraft): void {
  assertBrowserAvailable(ctx, draft.operationId);
  assertCustody(ctx);
  assertProvedDuoMethods(draft);
  const receipt = draft.attempts.findLast(entry => entry.generation === draft.generation);
  if (receipt?.scope === undefined) return unavailable();
  const credential = ctx.input.store(draft).readForScope(receipt.scope).find(entry => entry.credentialId === receipt.ceremony?.credentialId);
  if (credential?.state !== settledState(draft)) return unavailable();
}

function beginTransition(ctx: OnboardingContext, operationId: string): void {

  if (ctx.transition === operationId && ctx.recovery === undefined) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY");
  if (ctx.transition !== undefined || ctx.recovery !== undefined) return unavailable();
  ctx.transition = operationId;
}

function endTransition(ctx: OnboardingContext, operationId: string): void { if (ctx.transition !== operationId) return unavailable(); ctx.transition = undefined; }

function hasLiveAttempt(ctx: OnboardingContext, attemptId: string): boolean { const lease = ctx.leases.get(attemptId); return lease !== undefined && !lease.revoked && !lease.closed; }

async function close(ctx: OnboardingContext): Promise<void> {
  const failures: unknown[] = [];
  for (const operationId of new Set([...ctx.browsers.keys(), ...[...ctx.leases.values()].filter(lease => !lease.closed || lease.receiptPending).map(lease => lease.attempt.operationId)])) {
    try { await drain(ctx, operationId); } catch (error) { failures.push(error); }
  }
  try { await ctx.input.provider?.stop(); }
  catch (error) { retainCustody(ctx, error); failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "profile-onboarding-shutdown-unproved");
}

function assertClosed(ctx: OnboardingContext): void {
  if ([...ctx.leases.values()].some(lease => !lease.closed || lease.receiptPending)) return unavailable();
  if (ctx.browsers.size > 0) return unavailable();
  assertCustody(ctx);
}

function createOnboardingContext(input: {
  readonly clock: Clock;
  readonly provider?: ProfileOnboardingDuoProvider;
  readonly assertEnrollmentPrincipal?: (attempt: DraftDuoAttempt, verifiedPrincipal?: string) => void;
  readonly failureDiagnostic: (error: Error) => ProfileOnboardingDuoFailure;
  readonly onFailure: (attempt: DraftDuoAttempt, failure: ProfileOnboardingDuoFailure) => void;
  readonly onEvent: (draft: DuoDraft, event: ProfileOnboardingDuoEvent) => void;

  readonly read: (operationId: string) => DuoDraft;

  readonly update: <T>(operationId: string, change: (draft: DuoDraft) => Readonly<{ attempts: readonly SignUpDuoAttempt[]; result: T }>) => T;
  readonly publicState: (draft: DuoDraft) => ProfileOnboardingState | DuoReenrolState;
  readonly store: (draft: DuoDraft) => ReturnType<typeof createDuoCredentialStore>;
}) {
  const leases = new Map<string, Lease>();
  const retainedFailures: { error: unknown; lease?: Lease }[] = [];
  const browserHolds = new Map<string, ProfileSessionRefusedError>();
  const browsers = new Map<string, DraftDuoBrowserOwner>();
  const mutable: {
    transition: string | undefined;
    recovery: { operationId: string; generation: number; work: Promise<void> } | undefined;
  } = { transition: undefined, recovery: undefined };
  const ctx = { input, leases, retainedFailures, browserHolds, browsers, ...mutable };
  return ctx;
}

export type OnboardingContext = ReturnType<typeof createOnboardingContext>;

export function createProfileOnboarding(input: Parameters<typeof createOnboardingContext>[0]) {
  const ctx = createOnboardingContext(input);
  return {
    assertBrowserAvailable: assertBrowserAvailable.bind(null, ctx),
    showBrowser: showBrowser.bind(null, ctx),
    browserState: browserState.bind(null, ctx),
    reopenBrowser: reopenBrowser.bind(null, ctx),
    openPortal: openPortal.bind(null, ctx),
    start: start.bind(null, ctx),
    confirm: confirm.bind(null, ctx),
    cancelAttempt: cancelAttempt.bind(null, ctx),
    drain: drain.bind(null, ctx),
    recoverClosed: recoverClosed.bind(null, ctx),
    assertAbortable: assertAbortable.bind(null, ctx),
    verifyProved: verifyProved.bind(null, ctx),
    beginTransition: beginTransition.bind(null, ctx),
    endTransition: endTransition.bind(null, ctx),
    hasLiveAttempt: hasLiveAttempt.bind(null, ctx),
    close: close.bind(null, ctx),
    assertClosed: assertClosed.bind(null, ctx),
  };
}

function bindOpeningGeneration(ctx: OnboardingContext, operationId: string, generation: number): void {
  for (const lease of ctx.leases.values()) if (lease.opening && lease.browserGeneration === undefined && lease.attempt.operationId === operationId) lease.browserGeneration = generation;
}

function finishOpening(ctx: OnboardingContext, attempt: DraftDuoAttempt, provider: ProfileOnboardingDuoProvider): void {
  const lease = ctx.leases.get(attempt.attemptId); if (!lease) return unavailable();
  lease.opening = false;
  if (lease.revoked || ctx.transition !== undefined || ctx.recovery !== undefined) return unavailable();
  const generation = provider.browserState?.(attempt.operationId).generation;
  if (lease.browserGeneration !== undefined && lease.browserGeneration !== generation) return unavailable();
  lease.browserGeneration = generation;
}

function throwStartFailure(ctx: OnboardingContext, error: unknown): never {
  if (error instanceof Error && ctx.input.failureDiagnostic(error).kind === "unavailable") throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE", { cause: error });
  if (error instanceof Error && ctx.input.failureDiagnostic(error).kind === "refused") throw new ProfileSessionRefusedError("PROFILE_SETUP_REFUSED", { cause: error });
  throw error;
}
