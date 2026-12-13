import { completedResponseStream } from "./chatgpt-response-stream.js";
import { generateKeyPairSync, sign } from "node:crypto";
import type { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { createChatGptAccountService, type ChatGptAuthorization } from "../../../src/backend/accounts/chatgpt-account-service.js";
import { manualClock } from "../../../src/rules/time/clock.js";

import { createChatGptCredentialRepository } from "../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createBoundProfileFixture, type BoundProfileStorageFixture } from "./admission-fixture.js";

export function createChatGptFixtureSigningKeys() {
  return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

function requestUrl(input: Parameters<typeof fetch>[0]) {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function idToken({ clock, keys, nonce, claimsPatch, tamperSignature }: {
  clock: ReturnType<typeof manualClock>;
  keys: ReturnType<typeof createChatGptFixtureSigningKeys>;
  nonce: string;
  claimsPatch: Record<string, unknown>;
  tamperSignature: boolean;
}) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ iss: "https://auth.openai.com", aud: "oaiapp_fixture", sub: "synthetic-subject", name: "Synthetic Operator",
    email: "synthetic@example.com", exp: Math.floor(clock.nowMs() / 1000) + 3600, iat: Math.floor(clock.nowMs() / 1000), nonce, ...claimsPatch })).toString("base64url");
  return `${header}.${claims}.${tamperSignature ? "AAAA" : sign("RSA-SHA256", Buffer.from(`${header}.${claims}`), keys.privateKey).toString("base64url")}`;
}

function fixtureTransport(clock: ReturnType<typeof manualClock>, keys: ReturnType<typeof createChatGptFixtureSigningKeys>) {
  const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: "fixture-key", alg: "RS256", use: "sig" };
  let nonce = "", count = 0;
  const calls: { url: string; init: RequestInit }[] = [];
  let claimsPatch: { [key: string]: unknown } = {}, grantedScopes = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
  let sse = completedOcrStream("Synthetic form");
  let models: unknown = { models: [{ slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" }] };
  let modelsHook: ((init?: RequestInit) => Promise<Response>) | undefined;
  let revocationHook: (() => Promise<void>) | undefined;
  let revocationStatus = 200, discoveryPatch: { [key: string]: unknown } = {};
  let tokenHook: (() => Promise<void>) | undefined, tokenPatch: { [key: string]: unknown } = {}, tokenStatus = 200, tokenError = "invalid_grant", tamperSignature = false;
  let responseHook: ((init: RequestInit) => Response) | undefined;
  function responseFor(init: RequestInit) {
    return responseHook?.(init) ?? new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
  }
  const transport: typeof fetch = async (input, init = {}) => {
    const url = requestUrl(input);
    calls.push({ url, init });
    if (url.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer: "https://auth.openai.com", jwks_uri: "https://auth.openai.com/jwks",
      revocation_endpoint: "https://auth.openai.com/revoke", id_token_signing_alg_values_supported: ["RS256"], ...discoveryPatch });
    if (url.endsWith("/jwks")) return Response.json({ keys: [jwk] });
    if (url.endsWith("/oauth/token")) {
      await tokenHook?.(); count++;
      if (tokenStatus !== 200) return Response.json({ error: tokenError }, { status: tokenStatus });
      return Response.json({ access_token: `synthetic-access-${String(count)}`, refresh_token: `synthetic-refresh-${String(count)}`,
        id_token: idToken({ clock, keys, nonce, claimsPatch, tamperSignature }),
        token_type: "Bearer", expires_in: 3600, scope: grantedScopes, ...tokenPatch });
    }
    if (url.endsWith("/revoke")) { await revocationHook?.(); return new Response(revocationStatus === 200 ? "" : "synthetic-unavailable", { status: revocationStatus }); }
    if (url.endsWith("/models")) return modelsHook === undefined ? Response.json(models) : modelsHook(init);
    if (url.endsWith("/responses")) return responseFor(init);
    throw new Error("Unexpected synthetic URL");
  };
  return { transport, calls, setNonce: (value: string) => { nonce = value; },
    setClaims(patch: { [key: string]: unknown }) { claimsPatch = patch; },
    setModels(value: unknown) { models = value; }, setModelsHook(hook: (init?: RequestInit) => Promise<Response>) { modelsHook = hook; },
    setScopes(scopes: string) { grantedScopes = scopes; }, setSse(value: string) { sse = value; },
    setRevocation(status: number) { revocationStatus = status; }, setRevocationHook(hook: () => Promise<void>) { revocationHook = hook; }, setDiscovery(patch: { [key: string]: unknown }) { discoveryPatch = patch; },
    setTokenHook(hook: () => Promise<void>) { tokenHook = hook; },
    setToken(patch: { [key: string]: unknown }) { tokenPatch = patch; },
    setTokenStatus(status: number, error = "invalid_grant") { tokenStatus = status; tokenError = error; }, tamperSignature() { tamperSignature = true; },
    setResponse(hook: (init: RequestInit) => Response) { responseHook = hook; },
  };
}

export async function chatGptFixture(ownedAdmission?: RuntimeAdmission,
  profileFixture: () => Promise<BoundProfileStorageFixture> = createBoundProfileFixture, signingKeys = createChatGptFixtureSigningKeys) {
  const profile = ownedAdmission === undefined ? await profileFixture() : undefined;
  const admission = ownedAdmission ?? profile?.admission;
  if (admission === undefined) throw new Error("actual profile fixture admission required");
  const root = admission.stateRoot;
  const clock = manualClock(new Date("2026-10-12T12:00:00.000Z"));
  const { transport, calls, setNonce, ...controls } = fixtureTransport(clock, signingKeys());
  const repository = createChatGptCredentialRepository({ admission, stateRoot: root });
  const service = createChatGptAccountService({ admission, stateRoot: root, clock, fetch: transport });
  async function callback(attempt: Pick<ChatGptAuthorization, "authorizationUrl">, patch: { [key: string]: string | null } = {}) {
    const authorize = new URL(attempt.authorizationUrl);
    setNonce(authorize.searchParams.get("nonce") ?? "");
    const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    if (patch.error === undefined) callback.searchParams.set("code", "synthetic-code");
    callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
    if (patch.error === undefined && authorize.searchParams.get("client_id") === "dynamic_agent_client") callback.searchParams.set("client_id", "oaiapp_fixture");
    for (const [key, value] of Object.entries(patch)) { if (value === null) callback.searchParams.delete(key); else callback.searchParams.set(key, value); }
    return fetch(callback);
  }
  async function connected(usePlan = true) { const attempt = await service.signIn({ usePlan }); await callback(attempt); return attempt.completion; }
  async function cleanup() {
    await service.close();
    await profile?.close();
  }
  return { root, admission, clock, service, repository, transport, calls, callback, connected, cleanup,
    ...controls,
  };
}

export function completedOcrStream(text: string, model = "gpt-6.1-sol"): string {
  return completedResponseStream([{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] }], model);
}
