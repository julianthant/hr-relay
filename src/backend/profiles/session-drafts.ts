import type { SessionContext } from "./session-context.js";
import { createProfileOnboarding, duoAccountMatches, type DuoDraft } from "./profile-onboarding.js";
import type { DraftDuoAttempt } from "./onboarding-duo.js";
import { readOperations, writeOperation, admittedProfile, releaseOrdinary, deleteOperation, requireSession, storeFor } from "./session-authority.js";
import { type ProfileRegistryRow, type SignUpOperation, type DuoReenrolOperation, assertFinishedProfileOnboarding, firstDuoSelectionMatches } from "../../models/profiles/profile.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { withProfileLock } from "./registry.js";
import { createDuoCredentialStore } from "../storage/configuration/duo-credential-store.js";
import { systemClock, type Clock } from "../../rules/time/clock.js";
import { createHash, randomUUID } from "node:crypto";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { StartupRegistrationProof, RuntimeAdmission } from "../storage/admission/admission.js";
import { type ProfileOnboardingState, ProfileOnboardingStateSchema, type DuoReenrolState, DuoReenrolStateSchema } from "../../models/profiles/public-profile.js";
import type { OnboardingProfileSession } from "./profile-session.js";
import type { TimelineRepository } from "../../models/events/timeline.js";
import { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { appendDuoDiagnostic } from "../logs/duo-diagnostics.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { createDebugEventWriter } from "../logs/debug-events.js";
import { ProfileOnboardingDuoProviderError } from "../runtime/browser/onboarding-duo-provider.js";

export function wireOnboarding(ctx: SessionContext) {
  return createProfileOnboarding({
    ...onboardingDiagnostics(ctx),
    ...(ctx.input.onboardingDuo === undefined ? {} : { provider: ctx.input.onboardingDuo }),
    assertEnrollmentPrincipal: (attempt, principal) => assertFirstDuoPrincipal(ctx, attempt, principal),
    read: operationId => {
      const operation = readOperations(ctx).find((entry): entry is SignUpOperation | DuoReenrolOperation => entry.kind !== "logout" && entry.operationId === operationId);
      if (operation?.kind === "duo-reenrol") return reenrolDraft(registeredReenrol(ctx, operationId));
      if (operation === undefined || ctx.registry.read().profiles.some(row => row.profileId === operation.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      return signUpDraft(operation);
    },
    update: (operationId, change) => withProfileLock(ctx.machineRoot, () => {
      const operation = readOperations(ctx).find((entry): entry is SignUpOperation | DuoReenrolOperation => entry.kind !== "logout" && entry.operationId === operationId);
      if (operation?.kind === "duo-reenrol") {
        const current = registeredReenrol(ctx, operationId);
        if (current.commit !== undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        const outcome = change(reenrolDraft(current));
        writeOperation(ctx, { ...current, draft: { ...current.draft, attempts: [...outcome.attempts] } }); return outcome.result;
      }
      if (operation?.onboarding === undefined || operation.phase !== "applying"
        || ctx.registry.read().profiles.some(row => row.profileId === operation.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      const outcome = change(signUpDraft(operation)); writeOperation(ctx, { ...operation, onboarding: { ...operation.onboarding, attempts: [...outcome.attempts] } }); return outcome.result;
    }),
    publicState: draft => {
      const operation = readOperations(ctx).find((entry): entry is SignUpOperation | DuoReenrolOperation => entry.kind !== "logout" && entry.operationId === draft.operationId);
      if (operation?.kind === "duo-reenrol") return reenrolState(ctx, operation);
      if (operation === undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      return onboardingState(ctx, operation);
    },
    store: draft => createDuoCredentialStore(admittedProfile(ctx, draft.profileId), ctx.input.clock ?? systemClock),
  });
}

export function assertPublishedFinish(operation: SignUpOperation, registration: ProfileRegistryRow["registration"]): void {
  assertFinishedProfileOnboarding(operation);
  const draft = operation.onboarding, completion = registration.onboardingCompletion;
  if (operation.phase !== "publishing" || draft?.finish === undefined || completion === undefined
    || registration.operationId !== operation.operationId || registration.commandId !== operation.commandId || registration.writeId !== operation.writeId
    || completion.generation !== draft.generation || completion.finishId !== draft.finish.finishId || completion.finishedAt !== draft.finish.finishedAt) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  const receipt = draft.attempts.findLast(entry => entry.generation === draft.generation);
  if (createHash("sha256").update(canonicalJsonStringify(receipt)).digest("hex") !== completion.key.receiptDigest) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
}

export function settleSignUp(ctx: SessionContext, operation: SignUpOperation, proof?: StartupRegistrationProof): string {
  ctx.admission.assertWritable();
  if (!operation.workspace) assertFinishedProfileOnboarding(operation);
  if (operation.phase !== "publishing") { operation = { ...operation, phase: "publishing" }; writeOperation(ctx, operation); }
  const profile = ctx.admission.profiles.admitProfilePublication(operation.operationId);
  try { ctx.registry.publishSignUp(operation, profile, proof); }
  finally { profile.release(); }
  releaseOrdinary(ctx, operation.profileId);
  deleteOperation(ctx, operation.operationId);
  return operation.profileId;
}

export function signUpDraft(operation: SignUpOperation): DuoDraft {
  const draft = operation.onboarding;
  if (draft === undefined || operation.phase !== "applying" && !(operation.phase === "publishing" && draft.finish !== undefined)) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  return { operationId: operation.operationId, profileId: operation.profileId, accountId: draft.accountId, generation: draft.generation,
    attempts: draft.attempts, sealed: draft.finish !== undefined, aborted: draft.abort !== undefined, settle: "confirm" };
}

export function reenrolDraft(operation: DuoReenrolOperation): DuoDraft {
  return { operationId: operation.operationId, profileId: operation.profileId, accountId: operation.draft.accountId, generation: operation.draft.generation,
    attempts: operation.draft.attempts, sealed: operation.commit !== undefined, aborted: operation.abort !== undefined, settle: "stage" };
}

function duoSetupState(ctx: SessionContext, draft: DuoDraft, cancelOnly = false) {
  const method = () => {
    const attempt = draft.attempts.findLast(entry => entry.generation === draft.generation);
    if (draft.aborted || cancelOnly) return { state: "unavailable" as const, ceremonyObserved: false, portalAccepted: false, operatorConfirmed: false, exactCredentialRequestObserved: false };
    return describeAttempt(ctx, attempt);
  };
  const methods = { key: method() };
  return { operationId: draft.operationId, profileId: draft.profileId,
    step: methods.key.state === "complete" ? "ready" as const : "duo" as const, methods, browser: ctx.onboarding.browserState(draft.operationId) };
}

function describeAttempt(ctx: SessionContext, attempt: DuoDraft["attempts"][number] | undefined) {
  const idle = ctx.input.onboardingDuo === undefined ? "unavailable" as const : "idle" as const;
  const state = attempt?.state === "closed" ? idle : attempt?.state ?? idle;
  return { state: state === "pending" && orphanedAttempt(ctx, attempt) ? "unknown" as const : state,
    ...(attempt === undefined ? {} : { attemptId: attempt.attemptId }),
    ceremonyObserved: attempt?.ceremony !== undefined, portalAccepted: attempt?.portal?.acceptance === "portal-accepted",
    operatorConfirmed: attempt?.operatorConfirmedAt !== undefined,
    exactCredentialRequestObserved: attempt?.portal?.acceptance === "exact-credential-request" };
}

export function onboardingState(ctx: SessionContext, operation: SignUpOperation): ProfileOnboardingState {
  return ProfileOnboardingStateSchema.parse({ state: "onboarding", ...duoSetupState(ctx, signUpDraft(operation)) });
}

export function reenrolState(ctx: SessionContext, operation: DuoReenrolOperation, cancelOnly?: true): DuoReenrolState {
  return DuoReenrolStateSchema.parse({ state: "duo-reenrol", ...(cancelOnly && { cancelOnly }),
    ...duoSetupState(ctx, reenrolDraft(operation), cancelOnly) });
}

export function registeredReenrol(ctx: SessionContext, operationId: string): DuoReenrolOperation {
  const operation = readOperations(ctx).find((entry): entry is DuoReenrolOperation => entry.kind === "duo-reenrol" && entry.operationId === operationId);
  if (operation === undefined || !ctx.registry.read().profiles.some(row => row.profileId === operation.profileId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  if (operation.first && reenrolmentFor(ctx, operation.profileId)?.operationId !== operationId) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  return operation;
}

export function reenrolmentFor(ctx: SessionContext, profileId: string): DuoReenrolOperation | undefined {
  const open = readOperations(ctx).filter((entry): entry is DuoReenrolOperation => entry.kind === "duo-reenrol" && entry.profileId === profileId);
  if (open.length > 1) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  return open[0];
}

function universityCredentials(ctx: SessionContext, profileId: string) {
  const { entries, revision } = storeFor(ctx, profileId).read();
  const username = entries.ucpathUserId?.value.trim();
  if (!username || !entries.ucpathPassword?.value) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  return { username, revision };
}

export function universityRevision(ctx: SessionContext, profileId: string): number {
  return universityCredentials(ctx, profileId).revision;
}

function assertFirstDuoPrincipal(ctx: SessionContext, attempt: DraftDuoAttempt, principal?: string): void {
  const operation = reenrolmentFor(ctx, attempt.profileId);
  if (operation?.first === undefined || operation.operationId !== attempt.operationId) return;
  const registry = ctx.registry.read();
  const row = registry.profiles.find(entry => entry.profileId === attempt.profileId);
  if (principal === undefined || operation.commit || !row?.registration.workspace || row.duoState !== "not-set-up"
    || !firstDuoSelectionMatches(registry, operation, false)) throw new ProfileOnboardingDuoProviderError("refused", "scope");
  const { username, revision } = universityCredentials(ctx, attempt.profileId);
  const canonical = username.includes("@") ? username : `${username}@ucsd.edu`;
  if (revision !== operation.first.protectedRevision || !duoAccountMatches(canonical, principal)) {
    throw new ProfileOnboardingDuoProviderError("refused", "scope");
  }
}

function authorizedEpoch(epoch: number, current: number, cancel: boolean) {
  return epoch === current || cancel && epoch < current;
}

export function requireReenrol(ctx: SessionContext, token: string, operationId: string, mode: "continue" | "inspect" | "cancel" = "continue"): {
  session: { profileId: string; epoch: number; admission: RuntimeAdmission }; operation: DuoReenrolOperation;
} {
  const session = requireSession(ctx, token);
  if ("state" in session) throw new ProfileSessionRefusedError(session.code);
  const operation = registeredReenrol(ctx, operationId);
  if (operation.profileId !== session.profileId) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  const row = ctx.registry.read().profiles.find(entry => entry.profileId === session.profileId);
  if (operation.first === undefined ? row?.duoState !== "ready" : !row?.registration.workspace || row.duoState !== "not-set-up") {
    throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  }
  if (operation.first !== undefined) {
    if (!authorizedEpoch(operation.first.epoch, session.epoch, mode === "cancel")) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    if (mode === "continue" && operation.first.protectedRevision !== universityRevision(ctx, session.profileId)) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_CHANGED");
  }
  if (mode === "continue" && operation.abort !== undefined) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
  return { session, operation };
}

export function requireOnboardingSession(ctx: SessionContext, token: string, operationId: string) {
  const session = ctx.onboardingSessions.get(token);
  if (session?.operationId !== operationId) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  return session;
}

export function requireOnboarding(ctx: SessionContext, token: string, operationId: string, allowAbort = false): SignUpOperation {
  const session = requireOnboardingSession(ctx, token, operationId);
  ctx.admission.assertWritable();
  if (session.epoch !== ctx.registry.read().sessionGeneration) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  const operation = readOperations(ctx).find((entry): entry is SignUpOperation => entry.kind === "sign-up" && entry.operationId === operationId);
  if (operation?.onboarding === undefined || operation.phase !== "applying" && !(operation.phase === "publishing" && operation.onboarding.finish !== undefined)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  const published = ctx.registry.read().profiles.find(row => row.profileId === operation.profileId);
  if (published !== undefined) assertPublishedFinish(operation, published.registration);
  if (!allowAbort && operation.onboarding.abort !== undefined) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
  return operation;
}

export function issueOnboardingSession(ctx: SessionContext, operation: SignUpOperation): OnboardingProfileSession {
  for (const [token, pending] of ctx.onboardingSessions) if (pending.operationId === operation.operationId) ctx.onboardingSessions.delete(token);
  const token = randomUUID(); ctx.onboardingSessions.set(token, { operationId: operation.operationId, epoch: ctx.registry.read().sessionGeneration });
  return { ...onboardingState(ctx, operation), token };
}

function onboardingTimeline(ctx: SessionContext, profileId: string, clock: Clock, write: (repository: TimelineRepository) => void): void {
  const capability = admittedProfile(ctx, profileId);
  if (capability.checks.isProfileInitialization()) AuthorityDatabase.stopped.withProfileOnboardingTimeline(capability, clock, write);
}

function onboardingDiagnostics(ctx: SessionContext): Pick<Parameters<typeof createProfileOnboarding>[0], "onEvent" | "failureDiagnostic" | "clock" | "onFailure"> {
  return {
    onEvent: (draft, event) => {
      const clock = ctx.input.clock ?? systemClock;
      appendDuoDiagnostic(ctx.machineRoot, clock.now(), event);
      onboardingTimeline(ctx, draft.profileId, clock, repository => {
        const build = z.object({ version: z.string().min(1) }).parse(JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))).version;
        createDebugEventWriter({ repository, clock, build }).emit({ category: "duo",
          phase: event.stage === "refused" || event.stage === "aborted" ? "failed" : event.stage === "timed-out" ? "expired" : event.stage === "replied" ? "settled" : "started",
          ...(event.code === undefined ? {} : { code: event.code }), ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
          correlationId: event.requestId ?? draft.operationId, area: "profile-onboarding", reason: event.detail ? `${event.stage}-${event.detail}` : event.stage },
        { kind: "transport", connectionId: draft.operationId });
      });
    },
    failureDiagnostic: error => error instanceof ProfileOnboardingDuoProviderError ? { kind: error.kind, causeTag: error.reason } : { kind: "unknown", causeTag: "provider" }, clock: ctx.input.clock ?? systemClock,
    onFailure: (attempt, failure) => {
      const clock = ctx.input.clock ?? systemClock;
      onboardingTimeline(ctx, attempt.profileId, clock, repository => {
        const build = z.object({ version: z.string().min(1) }).parse(JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))).version;
        createDebugEventWriter({ repository, clock, build }).emit({ category: "duo", phase: "failed", correlationId: attempt.attemptId,
          area: "profile-onboarding", reason: failure.causeTag,
          code: "PROFILE_ONBOARDING_DUO_FAILED", message: JSON.stringify({ method: attempt.method, ...failure }), pinned: true },
        { kind: "transport", connectionId: attempt.operationId });
      });
    },
  };
}

function orphanedAttempt(ctx: SessionContext, attempt: DuoDraft["attempts"][number] | undefined): boolean {
  return attempt !== undefined && attempt.providerClosedAt === undefined && !ctx.onboarding.hasLiveAttempt(attempt.attemptId);
}
