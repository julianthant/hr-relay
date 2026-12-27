import type { AccountContext } from "./chatgpt-context.js";
import type { ChatGptInferenceDiagnostic } from "../../models/events/timeline.js";
import { randomUUID } from "node:crypto";
import { ChatGptAccountError, ChatGptResourceClosureUnprovedError, ChatGptDeliveryUncertainError, fault, type ChatGptAccountAuthority, nextChatGptLifecycle, PLAN_SCOPES } from "./chatgpt-lifecycle.js";
import { ChatGptCredentialError, forgotten, type ChatGptCredentialTransaction, type ChatGptCredentialRecord } from "../storage/configuration/chatgpt-credential-repository.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { requireRuntimeAdmission } from "../storage/admission/admission-identity.js";
import type { ChatGptAccountState, ChatGptSignedOut, ChatGptAccountStatus } from "../../models/dashboard/chatgpt-account.js";
import { privateEqual } from "../../rules/validation/private-equal.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { active, discovery, request, boundedEmptyResponse } from "./chatgpt-transport.js";

export function setDebugEvents(ctx: AccountContext, writer: NonNullable<typeof ctx.debugEvents>): void { ctx.debugEvents = writer; }

export function recordFailure(ctx: AccountContext, error: unknown, diagnostic: ChatGptInferenceDiagnostic, http: { method: "GET" | "POST"; route: string } | undefined = undefined): void {
  try {
    ctx.debugEvents?.emit({ category: "http", phase: "failed", correlationId: randomUUID(), area: "chatgpt-inference", reason: diagnostic.path,
      ...http, status: diagnostic.transport?.status, chatGptInference: diagnostic,
      code: error instanceof ChatGptAccountError || error instanceof ChatGptCredentialError ? error.code : http?.route === "/v1/responses" ? "CHATGPT_OCR_FAILED" : "CHATGPT_AUTH_UNAVAILABLE" });
  } catch (cause) {
    if (error instanceof ChatGptResourceClosureUnprovedError) throw new ChatGptResourceClosureUnprovedError(new AggregateError([error, cause], "ChatGPT response closure and diagnostics failed"));
    throw diagnostic.operation === "assistant" && error instanceof ChatGptDeliveryUncertainError ? new ChatGptDeliveryUncertainError(error.code, { cause }) : fault("CHATGPT_DIAGNOSTICS_UNAVAILABLE");
  }
}

export function assertResourceClosure(ctx: AccountContext): void {
  if (ctx.closureFailures.size > 0) throw new ChatGptResourceClosureUnprovedError(new AggregateError([...ctx.closureFailures.keys()], "ChatGPT resource closure is unproved"));
}

export function forgetEnded(ctx: AccountContext, transaction: ChatGptCredentialTransaction, current: ChatGptCredentialRecord, expired: Error): void {
  const next = forgotten(current);
  transaction.replace(next, current.revision);
  ctx.writtenAuthorities.set(expired, Object.freeze({ revision: next.revision, attemptGeneration: ctx.lifecycle.epoch, availability: "signed-out" }));
}

function assertAuthorityAdmission(ctx: AccountContext, expectedAdmission: RuntimeAdmission): void {
  requireRuntimeAdmission(expectedAdmission);
  expectedAdmission.checks.assertStateRoot(ctx.options.stateRoot);
  if (expectedAdmission.stateRoot !== ctx.options.stateRoot || expectedAdmission !== ctx.options.admission && ctx.options.admission.stateRoot !== ctx.options.stateRoot) throw fault("CHATGPT_AUTH_INVALID");
}

function projectAccount(ctx: AccountContext, record: ChatGptCredentialRecord | undefined): ChatGptAccountState {
  if (record?.session != null && ctx.rejectedSessionToken !== undefined && privateEqual(record.session.accessToken, ctx.rejectedSessionToken)) return { state: "expired" };
  if (record?.session != null && ctx.planFailureToken !== undefined && privateEqual(record.session.accessToken, ctx.planFailureToken))
    return { state: "unavailable", code: "CHATGPT_PLAN_DISABLED", message: ERROR_CATALOG.CHATGPT_PLAN_DISABLED.text };
  return publicState(record, ctx.clock.nowMs());
}

export function observeAccount(ctx: AccountContext, expectedAdmission: RuntimeAdmission) {
  assertAuthorityAdmission(ctx, expectedAdmission);
  const record = ctx.repository.read(), account = projectAccount(ctx, record);
  const availability = ctx.lifecycle.phase === "closed" ? "closed" : ctx.lifecycle.phase !== "idle" ? "pending" : accountAvailability(account);
  const authority: ChatGptAccountAuthority = Object.freeze({ revision: record === undefined ? null : record.revision, attemptGeneration: ctx.lifecycle.epoch, availability });
  return { record, account, authority };
}

export function currentAuthority(ctx: AccountContext, expectedAdmission: RuntimeAdmission): ChatGptAccountAuthority {
  return observeAccount(ctx, expectedAdmission).authority;
}

export async function readAuthority(ctx: AccountContext, expectedAdmission: RuntimeAdmission = ctx.options.admission): Promise<ChatGptAccountAuthority> {
  assertAuthorityAdmission(ctx, expectedAdmission);
  const view = currentAuthority(ctx, expectedAdmission);
  ctx.authorityViews.add(view);
  return view;
}

export function revalidateAuthority(ctx: AccountContext, captured: ChatGptAccountAuthority, expectedAdmission: RuntimeAdmission = ctx.options.admission): boolean {
  if (!ctx.authorityViews.has(captured)) return false;
  const current = currentAuthority(ctx, expectedAdmission);
  return current.availability === "available" && captured.availability === "available"
    && current.revision === captured.revision && current.attemptGeneration === captured.attemptGeneration;
}

export function readAccount(ctx: AccountContext): ChatGptAccountState {
  active(ctx);
  if (ctx.lifecycle.phase === "signing-out") return SIGNING_OUT_ACCOUNT;
  try { return projectAccount(ctx, ctx.repository.read()); }
  catch (error) {
    if (error instanceof ChatGptCredentialError) return { state: "unavailable", code: error.code, message: error.message };
    throw error;
  }
}

type RevocationPreparation = { kind: "prepared"; request: Parameters<typeof request>[1] } | { kind: "unavailable" };

async function prepareRevocation(ctx: AccountContext, refreshToken: string, clientId: string): Promise<RevocationPreparation> {
  try {
    const discovered = await discovery(ctx);
    return { kind: "prepared", request: { url: discovered.revocation, init: { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId }) } } };
  } catch (error) {
    ctx.retainCredentialClosure(error);
    return { kind: "unavailable" };
  }
}

async function revoke(ctx: AccountContext, prepared: Parameters<typeof request>[1], assertCurrent: () => void): Promise<"confirmed" | "unconfirmed"> {
  try {
    const response = await request(ctx, prepared);
    try {
      assertCurrent();
      return response.status === 200 && await boundedEmptyResponse(response) ? "confirmed" : "unconfirmed";
    } finally { await response.body?.cancel(); }
  } catch (error) {
    ctx.retainCredentialClosure(error);
    return "unconfirmed";
  }
}

const hasSignIn = (record: ChatGptCredentialRecord | undefined, cleared: boolean) => cleared || record?.registration != null;

function signOutReplacement(current: ChatGptCredentialRecord | undefined) {
  if (current === undefined || current.registration === null && current.clientId === null) return undefined;
  return { record: forgotten(current), revision: current.revision };
}

export async function disconnect(ctx: AccountContext, prepareBoundary?: (
  record?: { revision: number; clearedSignIn: boolean },
) => Promise<(remoteRevocation: ChatGptSignedOut["remoteRevocation"], signedIn: boolean) => void>): Promise<ChatGptSignedOut> {
  active(ctx);
  const attempt = ctx.lifecycle.phase === "signing-in" ? ctx.lifecycle.attempt : undefined, lifetime = Promise.withResolvers<PromiseSettledResult<ChatGptSignedOut>>();
  ctx.lifecycle = nextChatGptLifecycle(ctx.lifecycle, { kind: "sign-out", lifetime: lifetime.promise });
  const epoch = ctx.lifecycle.epoch;
  const assertCurrent = () => { active(ctx); if (epoch !== ctx.lifecycle.epoch) throw fault("CHATGPT_AUTH_CANCELLED"); };
  const operation = (async (): Promise<ChatGptSignedOut> => {
    if (prepareBoundary === undefined) { ctx.rejectedSessionToken = undefined; ctx.planFailureToken = undefined; }
    ctx.statusCheck?.controller.abort();
    for (const controller of ctx.requests) controller.abort();
    await attempt?.cancel(); assertCurrent();
    await Promise.allSettled([...ctx.accesses]); assertCurrent();
    await Promise.all([...ctx.inferenceLifetimes]); assertCurrent(); assertResourceClosure(ctx);
    return ctx.repository.withLock(async (transaction, clearedSignIn) => {
      assertCurrent();
      const current = transaction.read();
      const commit = prepareBoundary === undefined ? undefined : await prepareBoundary(current && { revision: current.revision, clearedSignIn });
      assertCurrent();
      const refreshToken = current?.session?.refreshToken, clientId = current?.clientId;
      const renewable = refreshToken != null && clientId != null;
      const prepared = renewable ? await prepareRevocation(ctx, refreshToken, clientId) : undefined;
      const replacement = signOutReplacement(current);
      assertResourceClosure(ctx); assertCurrent();
      let remoteRevocation: ChatGptSignedOut["remoteRevocation"] = renewable ? "unconfirmed" : "not-needed";
      if (commit !== undefined) {
        commit(remoteRevocation, hasSignIn(current, clearedSignIn));
        ctx.rejectedSessionToken = undefined;
        ctx.planFailureToken = undefined;
      }
      if (prepared?.kind === "prepared") {
        remoteRevocation = await revoke(ctx, prepared.request, assertCurrent);
        assertCurrent(); assertResourceClosure(ctx);
      }
      if (replacement !== undefined) transaction.replace(replacement.record, replacement.revision);
      return { state: "signed-out", remoteRevocation };
    });
  })();
  operation.then(value => { lifetime.resolve({ status: "fulfilled", value }); }, (reason: unknown) => { lifetime.resolve({ status: "rejected", reason }); });
  try { return await operation; }
  finally { ctx.lifecycle = nextChatGptLifecycle(ctx.lifecycle, { kind: "sign-out-done", lifetime: lifetime.promise }); }
}

export async function close(ctx: AccountContext): Promise<void> {
  const attempt = "attempt" in ctx.lifecycle ? ctx.lifecycle.attempt : undefined, signOut = "lifetime" in ctx.lifecycle ? ctx.lifecycle.lifetime : undefined;
  ctx.lifecycle = nextChatGptLifecycle(ctx.lifecycle, { kind: "close" }); ctx.rejectedSessionToken = undefined; ctx.planFailureToken = undefined;
  await attempt?.cancel();
  ctx.statusCheck?.controller.abort();
  for (const controller of ctx.requests) controller.abort();
  await Promise.allSettled([...ctx.accesses]);
  await Promise.all([...ctx.inferenceLifetimes]);
  let signOutFailure: unknown;
  const signedOut = await signOut;
  if (signedOut?.status === "rejected") {
    const error: unknown = signedOut.reason;
    if (!(error instanceof ChatGptAccountError) || !["CHATGPT_SERVICE_CLOSED", "CHATGPT_AUTH_CANCELLED", "CHATGPT_OCR_CANCELLED"].includes(error.code)) signOutFailure = error;
  }
  assertResourceClosure(ctx);
  if (signOutFailure instanceof Error) throw signOutFailure;
  if (signOutFailure !== undefined) throw new Error("ChatGPT sign-out failed", { cause: signOutFailure });
}

export function publicState(record: ChatGptCredentialRecord | undefined, now: number): ChatGptAccountState {
  if (record?.session == null || record.registration === null) return { state: "signed-out" };
  if (Date.parse(record.session.expiresAt) <= now) return { state: "expired" };
  if (record.session.usage === "unavailable") return { state: "unavailable", code: "CHATGPT_USAGE_UNAVAILABLE", message: ERROR_CATALOG.CHATGPT_USAGE_UNAVAILABLE.text };
  return { state: "connected", name: record.registration.name, email: record.registration.email, expiresAt: record.session.expiresAt,
    planUsage: !record.session.usePlan || !PLAN_SCOPES.every(scope => record.session?.scopes.includes(scope)) ? "disabled"
      : record.session.usage === "limit-reached" ? "limit-reached" : "enabled" };
}

export const SIGNING_OUT_ACCOUNT: ChatGptAccountState = Object.freeze({ state: "unavailable", code: "CHATGPT_AUTH_BUSY", message: ERROR_CATALOG.CHATGPT_AUTH_BUSY.text });

export function accountAvailability(account: ChatGptAccountState): ChatGptAccountAuthority["availability"] {
  if (account.state !== "connected") return account.state;
  return account.planUsage === "enabled" ? "available" : account.planUsage;
}

export function usageStatus(availability: ChatGptAccountAuthority["availability"]): ChatGptAccountStatus["usage"] {
  return availability === "available" || availability === "limit-reached" ? { state: availability, resetAt: null } : { state: "unavailable", reason: availability };
}
