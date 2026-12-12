import type { ChatGptCredentialRecord, ChatGptCredentialTransaction } from "../storage/configuration/chatgpt-credential-repository.js";
import { type ChatGptAccountAuthority, fault, RESOURCE, ChatGptAccountError, PLAN_SCOPES, type ChatGptAccountCode, ChatGptResourceClosureUnprovedError } from "./chatgpt-lifecycle.js";
import type { AccountContext } from "./chatgpt-context.js";
import { privateEqual } from "../../rules/validation/private-equal.js";
import type { ChatGptInferenceDiagnostic } from "../../models/events/timeline.js";
import { runtimeProfile } from "../app/config/runtime-isolation.js";
import { runtimeProfiles } from "../../models/config/define-runtime-isolation.js";
import { forgetEnded, accountAvailability, publicState, readAuthority, recordFailure, currentAuthority } from "./chatgpt-authority.js";
import { token, active, boundedJson, recordProviderCode } from "./chatgpt-transport.js";
import { z } from "zod";
import { ProviderErrorSchema } from "./chatgpt-responses-decoder.js";

export interface InferenceOperation {
    readonly credentials: ChatGptCredentialRecord;
    readonly epoch: number;
    readonly authority: ChatGptAccountAuthority;
    assertCurrent(this: void, recordedQuota?: boolean): void;
    advance(record: ChatGptCredentialRecord): void;
    close(): void;
  }

function needsRefresh(ctx: AccountContext, record: ChatGptCredentialRecord): boolean {
  return record.session !== null && (ctx.rejectedSessionToken !== undefined && privateEqual(record.session.accessToken, ctx.rejectedSessionToken)
    || Date.parse(record.session.expiresAt) <= ctx.clock.nowMs() + 60_000);
}

function unrenewableEnded(ctx: AccountContext, record: ChatGptCredentialRecord): boolean {
  return record.session !== null && record.session.refreshToken === null && (ctx.rejectedSessionToken !== undefined && privateEqual(record.session.accessToken, ctx.rejectedSessionToken)
    || Date.parse(record.session.expiresAt) <= ctx.clock.nowMs());
}

async function renewCredentials(ctx: AccountContext, { transaction, assertCurrent, signal, diagnostic }: {
  transaction: ChatGptCredentialTransaction;
  assertCurrent: () => void;
  signal?: AbortSignal;
  diagnostic?: ChatGptInferenceDiagnostic;
}): Promise<ChatGptCredentialRecord> {
  const epoch = ctx.lifecycle.epoch;
  assertCurrent();
  let current = transaction.read();
  if (current?.session == null || current.registration === null || current.clientId === null) throw fault("CHATGPT_ACCOUNT_EXPIRED");
  if (needsRefresh(ctx, current)) {
    assertRenewable(ctx, current, { transaction, epoch, diagnostic });
    if (current.session.earliestRefreshAt !== null && ctx.clock.nowMs() / 1000 < current.session.earliestRefreshAt) throw fault("CHATGPT_ACCOUNT_EXPIRED");
    let result;
    try { result = await token(ctx, { form: new URLSearchParams({ grant_type: "refresh_token", client_id: current.clientId, refresh_token: current.session.refreshToken!, resource: RESOURCE }), clientId: current.clientId, usePlan: current.session.usePlan, nonce: undefined, signal, diagnostic }); }
    catch (error) {
      assertCurrent();
      if (error instanceof ChatGptAccountError && error.code === "CHATGPT_ACCOUNT_EXPIRED" && epoch === ctx.lifecycle.epoch && ctx.lifecycle.phase !== "closed")
        forgetEnded(ctx, transaction, current, error);
      throw error;
    }
    assertCurrent();
    if (epoch !== ctx.lifecycle.epoch || ctx.lifecycle.phase === "closed") throw fault("CHATGPT_OCR_CANCELLED");
    verifyRotation(result, current.registration.subject, diagnostic);
    current = { ...current, ...result, session: { ...result.session, usage: current.session.usage }, revision: current.revision + 1 };
    transaction.replace(current, current.revision - 1);
  }
  return current;
}

async function access(ctx: AccountContext, { signal, expected, assertCurrent, diagnostic }: {
  signal: AbortSignal | undefined;
  expected: ChatGptAccountAuthority;
  assertCurrent: () => void;
  diagnostic?: ChatGptInferenceDiagnostic;
}): Promise<ChatGptCredentialRecord> {
  assertCurrent();
  if (!inferenceAuthorityCurrent(ctx, expected)) throw fault("CHATGPT_OCR_CANCELLED");
  const observed = ctx.repository.read();
  assertCurrent();
  if (!inferenceAuthorityCurrent(ctx, expected)) throw fault("CHATGPT_OCR_CANCELLED");
  if (observed?.session != null && observed.registration !== null && observed.clientId !== null
    && !needsRefresh(ctx, observed)) return observed;
  const check = () => {
    assertCurrent();
    if (!inferenceAuthorityCurrent(ctx, expected)) throw fault("CHATGPT_OCR_CANCELLED");
  };
  const operation = ctx.repository.withLock(transaction => renewCredentials(ctx, { transaction, assertCurrent: check, signal, diagnostic }));
  ctx.accesses.add(operation);
  try { return await operation; } finally { ctx.accesses.delete(operation); }
}

function recordAuthority(ctx: AccountContext, record: ChatGptCredentialRecord, epoch: number): ChatGptAccountAuthority {
  return Object.freeze({ revision: record.revision, attemptGeneration: epoch, availability: accountAvailability(publicState(record, ctx.clock.nowMs())) });
}

export async function beginInference(ctx: AccountContext, signal?: AbortSignal, assertCurrent: (recordedQuota?: boolean) => void = () => ctx.options.admission.assertProfileRuntime(), kind: "ocr" | "assistant" | "account" = "ocr"): Promise<InferenceOperation> {
  const cancelled = () => signal?.aborted === true;
  active(ctx);
  const completion = Promise.withResolvers<void>();
  ctx.inferenceLifetimes.add(completion.promise);
  const finish = () => { ctx.inferenceLifetimes.delete(completion.promise); completion.resolve(); };
  const diagnostic: ChatGptInferenceDiagnostic = { operation: kind, path: "auth-account", contentType: "missing", providerCode: "none" };
  try {
    assertCurrent();
    if (cancelled()) throw fault("CHATGPT_OCR_CANCELLED");
    const epoch = ctx.lifecycle.epoch, entry = ctx.repository.read();
    const before = await readAuthority(ctx);
    assertCurrent();
    if (entry === undefined || entry.session === null) throw fault("CHATGPT_ACCOUNT_EXPIRED");
    if (before.revision !== entry.revision || before.availability === "pending") throw fault("CHATGPT_OCR_CANCELLED");
    if (cancelled() || epoch !== ctx.lifecycle.epoch || !inferenceAuthorityCurrent(ctx, before)) throw fault("CHATGPT_OCR_CANCELLED");
    const credentials = await access(ctx, { signal, expected: before, assertCurrent, diagnostic }), session = credentials.session;
    assertCurrent();
    if (session === null || !session.usePlan || !PLAN_SCOPES.every(scope => session.scopes.includes(scope))) {
      const disabled = fault("CHATGPT_PLAN_DISABLED");
      ctx.writtenAuthorities.set(disabled, recordAuthority(ctx, credentials, epoch));
      throw disabled;
    }
    let authority = await inferenceAuthority(ctx, credentials, epoch), live = true;
    const operation: InferenceOperation = {
      credentials, epoch,
      get authority() { return authority; },
      assertCurrent(recordedQuota) {
        active(ctx); assertCurrent(recordedQuota);
        if (!live || signal?.aborted === true || epoch !== ctx.lifecycle.epoch || !inferenceAuthorityCurrent(ctx, authority)) throw fault("CHATGPT_OCR_CANCELLED");
      },
      advance(record) {
        authority = recordAuthority(ctx, record, epoch);
        ctx.authorityViews.add(authority);
      },
      close() { live = false; finish(); },
    };
    operation.assertCurrent();
    return operation;
  } catch (error) { finish(); recordFailure(ctx, error, diagnostic); throw error; }
}

export async function persistPlanUsage(ctx: AccountContext, operation: InferenceOperation, usage: "available" | "limit-reached" | "unavailable") {
  operation.assertCurrent();
  const observed = ctx.repository.read(); operation.assertCurrent();
  if (observed?.session?.usage === usage && !(usage === "available" && ctx.planFailureToken !== undefined
    && operation.credentials.session !== null && privateEqual(operation.credentials.session.accessToken, ctx.planFailureToken))) return;
  const recordedQuota = await ctx.repository.withLock(async transaction => {
    operation.assertCurrent();
    const current = transaction.read();
    if (current?.session == null || operation.credentials.session === null || current.clientId !== operation.credentials.clientId
      || !privateEqual(current.session.accessToken, operation.credentials.session.accessToken)) throw fault("CHATGPT_OCR_CANCELLED");
    let next = current;
    if (current.session.usage !== usage) {
      next = { ...current, revision: current.revision + 1, session: { ...current.session, usage } };
      transaction.replace(next, current.revision);
    }
    const clearFailure = usage === "available" && ctx.planFailureToken !== undefined && privateEqual(operation.credentials.session.accessToken, ctx.planFailureToken);
    if (clearFailure) ctx.planFailureToken = undefined;
    if (next !== current || clearFailure) operation.advance(next);
    const recordedQuota = next !== current && usage === "limit-reached";
    operation.assertCurrent(recordedQuota); return recordedQuota;
  });
  operation.assertCurrent(recordedQuota);
}

export async function rejectProviderCode(ctx: AccountContext, code: string | undefined, operation: InferenceOperation, resetAtSeconds?: number): Promise<void> {
  if (code === "subscription_sharing_usage_limit_exceeded") { await persistPlanUsage(ctx, operation, "limit-reached"); throw new ChatGptAccountError("CHATGPT_USAGE_LIMIT", resetAtSeconds); }
  if (code === "subscription_sharing_usage_unavailable") { await persistPlanUsage(ctx, operation, "unavailable"); throw fault("CHATGPT_USAGE_UNAVAILABLE"); }
  if (code === "model_not_found") throw fault("CHATGPT_MODEL_UNAVAILABLE");
  if (code === "rate_limit_exceeded") throw fault("CHATGPT_RATE_LIMITED");
  if (code === "insufficient_quota") throw new ChatGptAccountError("CHATGPT_USAGE_LIMIT", resetAtSeconds);
  if (code !== undefined && ["subscription_sharing_unsupported_capability", "subscription_sharing_route_not_supported", "invalid_request_error",
    "unsupported_value", "unsupported_parameter", "missing_required_parameter", "invalid_value", "invalid_type"].includes(code)) throw fault("CHATGPT_REQUEST_REJECTED");
}

export async function rejectPlanResponse(ctx: AccountContext, { response, operation, diagnostic, failureCode = "CHATGPT_OCR_FAILED" }: {
  response: Response;
  operation: InferenceOperation;
  diagnostic?: ChatGptInferenceDiagnostic;
  failureCode?: ChatGptAccountCode;
}): Promise<never> {
  operation.assertCurrent();
  const invokedAccessToken = operation.credentials.session?.accessToken;
  if (invokedAccessToken === undefined) throw fault("CHATGPT_PLAN_DISABLED");
  let failure: z.infer<typeof ProviderErrorSchema> | undefined;
  if (diagnostic !== undefined) diagnostic.path = "http-error-body";
  try {
    const body = z.object({ detail: z.union([z.string(), ProviderErrorSchema]).optional(), error: ProviderErrorSchema.nullish() })
      .parse(await boundedJson(new Response(response.body, { status: 200 })));
    failure = providerFailure(body);
  } catch (error) {
    if (error instanceof ChatGptResourceClosureUnprovedError) throw error;
    operation.assertCurrent(); throw fault(failureCode);
  }
  operation.assertCurrent(); const code = failure?.code ?? undefined;
  if (diagnostic !== undefined) { diagnostic.path = "http-error"; recordProviderCode(diagnostic, code); }
  await rejectProviderCode(ctx, code, operation, failure?.resets_at ?? undefined);
  if (response.status === 401) {
    ctx.rejectedSessionToken = invokedAccessToken;
    const expired = fault("CHATGPT_ACCOUNT_EXPIRED");
    if (operation.credentials.session?.refreshToken === null) await ctx.repository.withLock(async transaction => {
      const current = transaction.read();
      if (operation.epoch === ctx.lifecycle.epoch && ctx.lifecycle.phase !== "closed" && current?.session != null && privateEqual(current.session.accessToken, invokedAccessToken)) forgetEnded(ctx, transaction, current, expired);
    });
    throw expired;
  }
  return rejectStatus(ctx, response.status, invokedAccessToken, { code, failureCode });
}

export async function inferenceAuthority(ctx: AccountContext, credentials: ChatGptCredentialRecord, epoch: number): Promise<ChatGptAccountAuthority> {
  const authority = await readAuthority(ctx), current = ctx.repository.read();
  if (epoch !== ctx.lifecycle.epoch || ctx.lifecycle.phase === "closed" || !["available", "limit-reached", "unavailable"].includes(authority.availability) || current?.session == null || credentials.session === null
    || current.revision !== credentials.revision || current.clientId !== credentials.clientId || !privateEqual(current.session.accessToken, credentials.session.accessToken)) throw fault("CHATGPT_OCR_CANCELLED");
  return authority;
}

export function inferenceAuthorityCurrent(ctx: AccountContext, authority: ChatGptAccountAuthority): boolean {
  if (!ctx.authorityViews.has(authority)) return false;
  const current = currentAuthority(ctx, ctx.options.admission);
  return current.revision === authority.revision && current.attemptGeneration === authority.attemptGeneration && current.availability === authority.availability;
}

export async function consumeInferenceResponse<T>(ctx: AccountContext, response: Response, consume: () => Promise<T>): Promise<T> {
  let outcome: { readonly kind: "value"; readonly value: T } | { readonly kind: "error"; readonly error: unknown };
  try { outcome = { kind: "value", value: await consume() }; }
  catch (error) { outcome = { kind: "error", error }; }
  try {
    if (response.body?.locked === true) throw new Error("ChatGPT response reader remains owned");
    await response.body?.cancel();
  } catch (cause) {

    if (outcome.kind === "error" && outcome.error === cause
      && cause instanceof ChatGptAccountError && cause.code === "CHATGPT_OCR_CANCELLED") throw cause;
    const error = new ChatGptResourceClosureUnprovedError(outcome.kind === "value" ? cause
      : new AggregateError([outcome.error, cause], "ChatGPT response and closure failed"));
    ctx.retainResourceClosure(error, response); outcome = { kind: "error", error };
  }
  if (outcome.kind === "error") throw outcome.error;
  return outcome.value;
}

function assertRenewable(ctx: AccountContext, current: ChatGptCredentialRecord, { transaction, epoch, diagnostic }: { transaction: ChatGptCredentialTransaction; epoch: number; diagnostic: ChatGptInferenceDiagnostic | undefined }): void {
  const port = ctx.options.admission.lifetime.port;
  if (runtimeProfile !== "production" || port === runtimeProfiles.staging.lockPort || port === runtimeProfiles.development.lockPort) {
    throw fault("CHATGPT_RENEWAL_REFUSED");
  }
  if (diagnostic !== undefined) diagnostic.path = "auth-refresh";
  if (current.session!.refreshToken === null) {
    const expired = fault("CHATGPT_ACCOUNT_EXPIRED");
    if (unrenewableEnded(ctx, current) && epoch === ctx.lifecycle.epoch && ctx.lifecycle.phase !== "closed") forgetEnded(ctx, transaction, current, expired);
    throw expired;
  }
}

function verifyRotation(result: Awaited<ReturnType<typeof token>>, subject: string, diagnostic?: ChatGptInferenceDiagnostic): void {
  if (diagnostic !== undefined) diagnostic.path = "auth-refresh-rotation";
  if (result.session.refreshToken === null) throw fault("CHATGPT_AUTH_INVALID");
  if (diagnostic !== undefined) diagnostic.path = "auth-refresh-subject";
  if (result.registration.subject !== subject) throw fault("CHATGPT_AUTH_INVALID");
}

function rejectStatus(ctx: AccountContext, status: number, invokedAccessToken: string, { code, failureCode }: { code: string | undefined; failureCode: ChatGptAccountCode }): never {
  if (status === 403 && (code === undefined || ["subscription_sharing_user_not_eligible", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context"].includes(code))) {
    ctx.planFailureToken = invokedAccessToken; throw fault("CHATGPT_PLAN_DISABLED");
  }
  if (status === 503) throw fault("CHATGPT_USAGE_UNAVAILABLE");
  if (status === 400 || status === 422) throw fault("CHATGPT_REQUEST_REJECTED");
  throw fault(failureCode);
}

function providerFailure(body: { error?: z.infer<typeof ProviderErrorSchema> | null | undefined; detail?: string | z.infer<typeof ProviderErrorSchema> | undefined }) {
  return body.error?.code != null ? body.error : typeof body.detail === "object" ? body.detail : undefined;
}
