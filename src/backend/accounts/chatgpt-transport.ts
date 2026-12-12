import { z } from "zod";
import { AUTH, fault, type ChatGptAccountCode, ChatGptAccountError, ChatGptResourceClosureUnprovedError } from "./chatgpt-lifecycle.js";
import { type ChatGptInferenceDiagnostic, ChatGptInferenceDiagnosticSchema } from "../../models/events/timeline.js";
import type { AccountContext } from "./chatgpt-context.js";
import { inferenceContentType } from "./chatgpt-responses-decoder.js";
import { createPublicKey, verify } from "node:crypto";
import { privateEqual } from "../../rules/validation/private-equal.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";

export const CallbackSchema = z.union([
  z.strictObject({ code: z.string().min(1).max(8192), state: z.string(), client_id: z.string().optional(), scope: z.string().optional(), iss: z.literal(AUTH).optional() }),
  z.strictObject({ error: z.string().min(1), state: z.string(), error_description: z.string().optional(), error_uri: z.string().optional(), iss: z.literal(AUTH).optional() }),
]);

const DiscoverySchema = z.object({ issuer: z.literal(AUTH), jwks_uri: z.url(), revocation_endpoint: z.url(), id_token_signing_alg_values_supported: z.array(z.string()) });

const TokenSchema = z.object({ access_token: z.string().min(1).max(16_384), refresh_token: z.string().min(1).max(16_384).optional(),
  id_token: z.string().min(1).max(16_384), token_type: z.literal("Bearer"), expires_in: z.number().int().positive().max(86_400),
  scope: z.string().max(4096), earliest_refresh_at: z.number().int().nonnegative().optional() });

const ClaimsSchema = z.object({ iss: z.literal(AUTH), aud: z.union([z.string(), z.array(z.string())]), sub: z.string().min(1).max(256),
  exp: z.number().int(), iat: z.number().int(), nonce: z.string().optional(), name: z.string().min(1).max(256), email: z.email(),
  nbf: z.number().int().optional(), azp: z.string().optional() });

function authUrl(value: string): string {
  const url = new URL(value);
  if (url.origin !== AUTH || url.username !== "" || url.password !== "" || url.hash !== "") throw fault("CHATGPT_AUTH_INVALID");
  return url.href;
}

export async function boundedJson(response: Response, diagnostic?: ChatGptInferenceDiagnostic, invalidCode: ChatGptAccountCode = "CHATGPT_AUTH_INVALID", maxBytes = 64_000): Promise<unknown> {
  if (!response.ok || response.body === null) return rejectMissingBody(response, diagnostic, invalidCode);
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  let outcome: { readonly kind: "value"; readonly value: unknown } | { readonly kind: "error"; readonly error: unknown }, readError: unknown;
  try {
    for (;;) { const chunk = await reader.read(); if (chunk.done) break; size += chunk.value.length;
      if (size > maxBytes) rejectOversize(invalidCode, diagnostic); chunks.push(chunk.value); }
    outcome = decodeJson(chunks, invalidCode, diagnostic);
  } catch (error) { readError = error; outcome = { kind: "error", error: jsonReadError(error, invalidCode, diagnostic) }; }

  try { await reader.cancel(); } catch (error) { if (readError === undefined || error !== readError) outcome = { kind: "error", error: error instanceof ChatGptResourceClosureUnprovedError ? error : fault("CHATGPT_AUTH_UNAVAILABLE") }; }
  reader.releaseLock();
  if (outcome.kind === "error") throw outcome.error;
  return outcome.value;
}

export async function boundedEmptyResponse(response: Response): Promise<boolean> {
  if (response.body === null) return true;
  const reader = response.body!.getReader();
  try { for (;;) { const chunk = await reader.read(); if (chunk.done) return true; if (chunk.value.length > 0) return false; } }
  finally { await reader.cancel(); reader.releaseLock(); }
}

export async function request(ctx: AccountContext, { url, init, signal, diagnostic }: {
  url: string;
  init: RequestInit;
  signal?: AbortSignal;
  diagnostic?: ChatGptInferenceDiagnostic;
}): Promise<Response> {
  active(ctx);
  const controller = new AbortController(); ctx.requests.add(controller);
  const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000), ...(signal === undefined ? [] : [signal])]);
  try {
    const { transport } = ctx;
    const response = await interruptible(transport(url, { ...init, signal: combined, redirect: "error" }), combined);
    if (diagnostic !== undefined) diagnostic.transport = { source: ctx.options.fetch === undefined ? "native" : "injected", status: response.status,
      contentType: inferenceContentType(response.headers.get("content-type")), hasBody: response.body !== null, redirected: response.redirected,
      target: response.url === "" ? "missing" : response.url === url ? "expected" : "other" };
    if (diagnostic !== undefined) { diagnostic.contentType = inferenceContentType(response.headers.get("content-type")); diagnostic.hasBody = response.body !== null; }
    if (response.body === null) { ctx.requests.delete(controller); return response; }
    return ownedResponse(ctx, response, controller, combined);
  }
  catch (error) { ctx.retainCredentialClosure(error); ctx.requests.delete(controller); throw fault(signal?.aborted === true || controller.signal.aborted ? "CHATGPT_OCR_CANCELLED" : "CHATGPT_AUTH_UNAVAILABLE"); }
}

export async function discovery(ctx: AccountContext, signal?: AbortSignal, diagnostic?: ChatGptInferenceDiagnostic) {
  if (diagnostic !== undefined) diagnostic.path = "auth-discovery";
  const result = DiscoverySchema.safeParse(await boundedJson(await request(ctx, { url: `${AUTH}/.well-known/openid-configuration`, init: {}, signal, diagnostic }), diagnostic));
  if (!result.success || !result.data.id_token_signing_alg_values_supported.includes("RS256")) throw fault("CHATGPT_AUTH_INVALID");
  return { jwks: authUrl(result.data.jwks_uri), revocation: authUrl(result.data.revocation_endpoint) };
}

async function verifiedClaims(ctx: AccountContext, { token, clientId, nonce, signal, diagnostic }: {
  token: string;
  clientId: string;
  nonce: string | undefined;
  signal?: AbortSignal;
  diagnostic?: ChatGptInferenceDiagnostic;
}) {
  try {
    if (diagnostic !== undefined) diagnostic.path = "auth-id-token-header";
    const { header, headerPart, claimsPart, signaturePart } = tokenHeader(token);
    const discovered = await discovery(ctx, signal, diagnostic);
    if (diagnostic !== undefined) diagnostic.path = "auth-jwks";
    const jwks = z.object({ keys: z.array(z.object({ kty: z.literal("RSA"), kid: z.string(), n: z.string(), e: z.string(), use: z.literal("sig").optional(), alg: z.literal("RS256").optional() })).max(32) })
      .parse(await boundedJson(await request(ctx, { url: discovered.jwks, init: {}, signal, diagnostic }), diagnostic));
    const keys = jwks.keys.filter(key => key.kid === header.kid);
    if (keys.length !== 1 || keys[0] === undefined) throw fault("CHATGPT_AUTH_INVALID");
    const key = createPublicKey({ key: keys[0], format: "jwk" });
    if (diagnostic !== undefined) diagnostic.path = "auth-id-token-signature";
    if (!verify("RSA-SHA256", Buffer.from(`${headerPart}.${claimsPart}`), key, Buffer.from(signaturePart, "base64url"))) throw fault("CHATGPT_AUTH_INVALID");
    if (diagnostic !== undefined) diagnostic.path = "auth-id-token-claims";
    const claims = ClaimsSchema.parse(JSON.parse(Buffer.from(claimsPart, "base64url").toString("utf8")));
    verifyClaimValues(ctx, claims, { clientId, nonce, diagnostic });
    return claims;
  } catch (error) { if (error instanceof ChatGptAccountError) throw error; throw fault("CHATGPT_AUTH_INVALID"); }
}

export async function token(ctx: AccountContext, { form, clientId, usePlan, nonce, signal, diagnostic }: {
  form: URLSearchParams;
  clientId: string;
  usePlan: boolean;
  nonce?: string;
  signal?: AbortSignal;
  diagnostic?: ChatGptInferenceDiagnostic;
}) {
  if (diagnostic !== undefined) diagnostic.path = "auth-token-http";
  const response = await request(ctx, { url: `${AUTH}/api/accounts/oauth/token`, init: { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form }, signal, diagnostic });
  if (response.status === 400 || response.status === 401) {
    if (diagnostic !== undefined) diagnostic.path = "auth-token-body";
    const error = z.object({ error: z.string() }).safeParse(await boundedJson(new Response(response.body, { status: 200 }), diagnostic));
    if (diagnostic !== undefined) recordProviderCode(diagnostic, error.success ? error.data.error : undefined);
    throw fault(error.success && ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"].includes(error.data.error)
      ? "CHATGPT_ACCOUNT_EXPIRED" : "CHATGPT_AUTH_UNAVAILABLE");
  }
  if (diagnostic !== undefined) diagnostic.path = "auth-token-body";
  const body = await boundedJson(response, diagnostic);
  if (diagnostic !== undefined) diagnostic.path = "auth-token-schema";
  const parsed = TokenSchema.safeParse(body); if (!parsed.success) throw fault("CHATGPT_AUTH_INVALID");
  const claims = await verifiedClaims(ctx, { token: parsed.data.id_token, clientId, nonce, signal, diagnostic });
  return { registration: { subject: claims.sub, name: claims.name, email: claims.email }, session: {
    accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token ?? null, idToken: parsed.data.id_token,
    expiresAt: IsoInstantSchema.parse(new Date(ctx.clock.nowMs() + parsed.data.expires_in * 1000).toISOString()), earliestRefreshAt: parsed.data.earliest_refresh_at ?? null,
    scopes: parsed.data.scope.split(/\s+/u).filter(Boolean), usePlan, usage: "available" as const,
  } };
}

export function recordProviderCode(diagnostic: ChatGptInferenceDiagnostic, code: string | undefined): void {
  const parsed = ChatGptInferenceDiagnosticSchema.shape.providerCode.exclude(["none", "unknown"]).safeParse(code);
  diagnostic.providerCode = code === undefined ? "none" : parsed.success ? parsed.data : "unknown";
}

async function interruptible<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => { throw fault("CHATGPT_OCR_CANCELLED"); };
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(fault("CHATGPT_OCR_CANCELLED")); });
  signal.addEventListener("abort", abort, { once: true });
  try { if (signal.aborted) abort(); return await Promise.race([operation, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

export function active(ctx: AccountContext): void { if (ctx.lifecycle.phase === "closed") throw fault("CHATGPT_SERVICE_CLOSED"); ctx.options.admission.assertLive(); }

function ownedResponse(ctx: AccountContext, response: Response, controller: AbortController, combined: AbortSignal): Response {
  const reader = response.body!.getReader();
  let readerClosure: Promise<void> | undefined;
  function closeReader(cancel: boolean): Promise<void> {
    readerClosure ??= (async () => {
      const failures: unknown[] = [];

      if (cancel) try { await reader.cancel(); } catch (cause) { if (!combined.aborted || cause !== combined.reason) failures.push(cause); }
      try { reader.releaseLock(); } catch (cause) { failures.push(cause); }
      ctx.requests.delete(controller);
      if (failures.length !== 0) {
        const error = new ChatGptResourceClosureUnprovedError(new AggregateError(failures, "ChatGPT transport closure failed"));
        ctx.retainResourceClosure(error, reader, response, controller); throw error;
      }
    })();
    return readerClosure;
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(target) {
      try {
        const chunk = await interruptible(reader.read(), combined);
        if (chunk.done) { await closeReader(false); target.close(); }
        else target.enqueue(chunk.value);
      } catch (cause) {
        let error = cause instanceof ChatGptResourceClosureUnprovedError ? cause : fault(combined.aborted ? "CHATGPT_OCR_CANCELLED" : "CHATGPT_AUTH_UNAVAILABLE");
        try { await closeReader(true); } catch (cleanup) {
          if (!(cleanup instanceof ChatGptResourceClosureUnprovedError)) throw cleanup;
          error = cleanup;
        }
        target.error(error);
      }
    },
    cancel: () => closeReader(true),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function tokenHeader(token: string) {
  const parts = token.split("."); if (parts.length !== 3) throw fault("CHATGPT_AUTH_INVALID");
  const [headerPart, claimsPart, signaturePart] = parts;
  if (headerPart === undefined || claimsPart === undefined || signaturePart === undefined) throw fault("CHATGPT_AUTH_INVALID");
  const header = z.object({ alg: z.literal("RS256"), kid: z.string().min(1) }).parse(JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")));
  return { header, headerPart, claimsPart, signaturePart };
}

function verifyClaimValues(ctx: AccountContext, claims: z.infer<typeof ClaimsSchema>, { clientId, nonce, diagnostic }: { clientId: string; nonce: string | undefined; diagnostic: ChatGptInferenceDiagnostic | undefined }): void {
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud, seconds = ctx.clock.nowMs() / 1000;
  if (diagnostic !== undefined) diagnostic.path = "auth-id-token-audience";
  if (!audiences.includes(clientId) || audiences.length > 1 && claims.azp !== clientId || claims.azp !== undefined && claims.azp !== clientId) throw fault("CHATGPT_AUTH_INVALID");
  if (diagnostic !== undefined) diagnostic.path = "auth-id-token-time";
  if (claims.exp <= seconds || claims.iat > seconds || claims.nbf !== undefined && claims.nbf > seconds) throw fault("CHATGPT_AUTH_INVALID");
  verifyNonce(claims.nonce, nonce, diagnostic);
}

function verifyNonce(observed: string | undefined, nonce: string | undefined, diagnostic?: ChatGptInferenceDiagnostic): void {
  if (diagnostic !== undefined) diagnostic.path = "auth-id-token-nonce";
  if (nonce !== undefined && (observed === undefined || !privateEqual(observed, nonce))) throw fault("CHATGPT_AUTH_INVALID");
}

async function rejectMissingBody(response: Response, diagnostic: ChatGptInferenceDiagnostic | undefined, invalidCode: ChatGptAccountCode): Promise<never> {
  if (diagnostic !== undefined) diagnostic.jsonFailure = "missing-body";
  await response.body?.cancel();
  throw fault(invalidCode === "CHATGPT_AUTH_INVALID" ? "CHATGPT_AUTH_UNAVAILABLE" : invalidCode);
}

function decodeJson(chunks: Uint8Array[], invalidCode: ChatGptAccountCode, diagnostic?: ChatGptInferenceDiagnostic) {
  let outcome: { kind: "value"; value: unknown } | { kind: "error"; error: unknown };
  if (diagnostic !== undefined) diagnostic.jsonFailure = "decode";
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  if (diagnostic !== undefined) diagnostic.jsonFailure = "parse";
  try { outcome = { kind: "value", value: JSON.parse(text) as unknown }; }
  catch { outcome = { kind: "error", error: fault(invalidCode) }; }
  if (outcome.kind === "value" && diagnostic !== undefined) delete diagnostic.jsonFailure;
  return outcome;
}

function rejectOversize(code: ChatGptAccountCode, diagnostic?: ChatGptInferenceDiagnostic): never {
  if (diagnostic !== undefined) diagnostic.jsonFailure = "too-large";
  throw fault(code);
}

function jsonReadError(error: unknown, invalidCode: ChatGptAccountCode, diagnostic?: ChatGptInferenceDiagnostic) {
  if (diagnostic !== undefined) diagnostic.jsonFailure ??= "read";
  return error instanceof ChatGptAccountError ? error : fault(invalidCode);
}
