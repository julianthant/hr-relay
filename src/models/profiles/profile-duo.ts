import type { DuoReenrolOperation } from "./profile.js";
import type { ProfileRegistryDocument } from "./profile-registry.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { z } from "zod";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { DuoEnrollmentScopeSchema } from "../config/duo-credential-store.js";

export const ProfileOnboardingDuoFailureSchema = z.strictObject({
  kind: z.enum(["unavailable", "refused", "unknown"]),
  causeTag: z.enum(["scope", "revoked", "busy", "browser-root", "browser-lifetime", "counter", "worker", "provider", "aborted", "timed-out", "request-refused"]),
});
export type ProfileOnboardingDuoFailure = z.infer<typeof ProfileOnboardingDuoFailureSchema>;

export const DuoDiagnosticExceptionTypeSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u);
export const DuoPortalDiagnosticCodeSchema = z.enum([
  "UCSD_SSO_SCOPE", "UCSD_SSO_FIELDS", "UCSD_SSO_REDIRECT_TIMEOUT", "UCSD_SSO_FORM_TIMEOUT", "ONBOARDING_DUO_FOCUS_FAILED",
  "UCSD_DUO_NAVIGATION_TIMEOUT", "UCSD_SSO_SUBMIT_TIMEOUT",
  "copy-signin-duo-scope", "copy-signin-duo-gate-unavailable", "copy-signin-duo-phone-already-requested", "copy-signin-duo-push-unanswered",
  "copy-signin-duo-device-list-unavailable", "copy-signin-duo-method-unavailable", "copy-signin-duo-receipt-unavailable",
]);
const DuoDiagnosticCodeSchema = z.enum([
  ...DuoPortalDiagnosticCodeSchema.options,
  "ONBOARDING_DUO_ALREADY_STARTED",
  "ONBOARDING_DUO_BROKER_BUSY",
  "ONBOARDING_DUO_BUSY",
  "ONBOARDING_DUO_ENROLL_REFUSED",
  "ONBOARDING_DUO_EVENT_UNRECORDED",
  "ONBOARDING_DUO_KEY_REQUIRED",
  "ONBOARDING_DUO_NATIVE_FAILED",
  "ONBOARDING_DUO_NATIVE_ORIGIN",
  "ONBOARDING_DUO_NATIVE_REQUIRED",
  "ONBOARDING_DUO_NATIVE_UNAVAILABLE",
  "ONBOARDING_DUO_NATIVE_UNRECORDED",
  "ONBOARDING_DUO_PORTAL_UNRECORDED",
  "ONBOARDING_DUO_REFUSED",
  "ONBOARDING_DUO_REQUEST",
  "ONBOARDING_DUO_REVOKED",
  "ONBOARDING_DUO_SCOPE",
  "ONBOARDING_DUO_SCOPE_ACCOUNT",
  "ONBOARDING_DUO_SCOPE_DOCUMENT",
  "ONBOARDING_DUO_SCOPE_REQUEST",
  "ONBOARDING_DUO_SCOPE_SENDER",
  "ONBOARDING_DUO_SCOPE_USERNAME",
  "ONBOARDING_DUO_SESSION_UNAVAILABLE",
  "ONBOARDING_DUO_WORKER_UNAVAILABLE",
  "ONBOARDING_DUO_UNKNOWN",
  "ONBOARDING_DUO_PROVIDER_FAILED",
  "ONBOARDING_DUO_SLOW_OPERATION",
]);
export const DuoDiagnosticOperationSchema = z.enum(["browser-setup", "attempt-setup", "browser-request", "broker-request", "portal-open", "browser-focus", "browser-return",
  "close-attempt", "close-launch", "close-worker", "close-pages", "close-context", "close-callbacks", "close-pump", "close-native-proof"]);

export const DUO_SCREENS = ["duo-error", "trust-prompt", "push-sent", "device-list", "push-options", "other-options", "duo-gate", "sso-page", "unknown"] as const;
export const DuoScreenSchema = z.enum(DUO_SCREENS);
export const DuoFrameOriginSchema = z.enum(["duo", "ucsd-duo", "ucsd-sso", "not-allowlisted"]);
export const COPY_DUO_FRAME_LIMIT = 32;
const CopyDuoScreenSchema = z.strictObject({
  stage: z.enum(["gate", "push-options", "after-push"]),
  screen: z.enum([...DUO_SCREENS, "capture-timeout"]),
  frames: z.array(DuoFrameOriginSchema).max(COPY_DUO_FRAME_LIMIT),
  framesTruncated: z.literal(true).optional(),
});
export type CopyDuoScreen = z.infer<typeof CopyDuoScreenSchema>;
export const CopyDuoScreensSchema = z.array(CopyDuoScreenSchema).max(3);

export const ProfileOnboardingDuoEventSchema = z.strictObject({
  stage: z.enum(["intercepted", "forwarded", "backend-received", "replied", "refused", "timed-out", "aborted", "platform-native", "platform-virtual", "slow-operation"]),
  requestId: z.uuid().optional(),
  detail: z.enum(["sender", "request", "document", "account", "username", "backend", "native-scope", "native-origin", "native-unavailable", "native-security", "native-not-allowed", "native-other", "already-started", "broker-busy", "busy", "enroll-refused", "event-unrecorded", "key-required", "native-failed", "native-required", "refused", "revoked", "scope", "session-unavailable", "native-unrecorded", "portal-unrecorded", "browser-root", "browser-lifetime", "counter", "worker", "provider", "aborted", "timed-out", "request-refused", "worker-unavailable"]).optional(),
  code: DuoDiagnosticCodeSchema.optional(),
  exceptionType: DuoDiagnosticExceptionTypeSchema.optional(),
  operation: DuoDiagnosticOperationSchema.optional(),
  durationMs: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  screens: CopyDuoScreensSchema.optional(),
});
export type ProfileOnboardingDuoEvent = z.infer<typeof ProfileOnboardingDuoEventSchema>;

export const SignUpDuoAttemptSchema = z.strictObject({
  attemptId: z.uuid(), generation: z.number().int().safe().positive(), method: z.literal("key"),
  expiresAt: IsoInstantSchema, state: z.enum(["pending", "complete", "unknown", "closed"]),
  scope: DuoEnrollmentScopeSchema.optional(),
  ceremony: z.strictObject({ credentialId: z.string().min(1), requestId: z.string().min(1) }).optional(),
  portal: z.strictObject({ credentialId: z.string().min(1), requestId: z.string().min(1),
    acceptance: z.enum(["portal-accepted", "exact-credential-request"]) }).optional(),
  operatorConfirmedAt: IsoInstantSchema.optional(),
  providerClosedAt: IsoInstantSchema.optional(),
  failure: ProfileOnboardingDuoFailureSchema.optional(),
});
export const SignUpOnboardingSchema = z.strictObject({
  accountId: z.uuid(),
  generation: z.number().int().safe().positive(),
  attempts: z.array(SignUpDuoAttemptSchema),
  finish: z.strictObject({ finishId: z.uuid(), finishedAt: IsoInstantSchema }).optional(),
  abort: z.strictObject({ operationId: z.uuid(), generation: z.number().int().safe().positive() }).optional(),
});
export type SignUpDuoAttempt = z.infer<typeof SignUpDuoAttemptSchema>;

type DuoProofDraft = Readonly<{ accountId: string; generation: number; attempts: readonly SignUpDuoAttempt[] }>;

export function assertProvedDuoMethods(draft: DuoProofDraft) {
  const attempt = draft.attempts.findLast(entry => entry.generation === draft.generation);
  if (attempt?.state !== "complete" || attempt.scope?.accountId !== draft.accountId || attempt.providerClosedAt === undefined
    || attempt.ceremony === undefined || attempt.portal !== undefined && attempt.ceremony.credentialId !== attempt.portal.credentialId
    || attempt.operatorConfirmedAt === undefined && attempt.portal === undefined) {
    throw new Error("profile-onboarding-incomplete");
  }
  return { attempt, credentialId: attempt.ceremony.credentialId };
}

export function firstDuoProof(draft: DuoProofDraft) {
  const { attempt, credentialId } = assertProvedDuoMethods(draft);
  const ids = new Set(draft.attempts.map(entry => entry.attemptId));
  if (draft.generation !== 1 || ids.size !== draft.attempts.length || attempt.scope?.armId !== attempt.attemptId
    || attempt.scope.expiresAt !== attempt.expiresAt || attempt.failure !== undefined
    || draft.attempts.some(entry => entry.generation !== draft.generation || entry.providerClosedAt === undefined
      || entry !== attempt && (entry.state !== "closed" || entry.failure?.kind === "unknown"))) {
    throw new Error("profile-onboarding-incomplete");
  }
  return { credentialId, scope: attempt.scope, proofDigest: sha256Hex(canonicalJsonStringify(draft)) };
}

export function firstDuoOperationDigest(operation: DuoReenrolOperation): string {
  return sha256Hex(canonicalJsonStringify(operation));
}

export function firstDuoSelectionMatches(registry: ProfileRegistryDocument, operation: DuoReenrolOperation, stopped: boolean): boolean {
  return operation.first !== undefined && (registry.activeProfileId === operation.profileId && registry.sessionGeneration === operation.first.epoch
    || stopped && operation.commit !== undefined && registry.activeProfileId === null
      && registry.sessionGeneration === operation.first.epoch + 1 && registry.retiredFirstDuo === firstDuoOperationDigest(operation));
}
