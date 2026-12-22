import { createAccountContext, type AccountContext } from "./chatgpt-context.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import type { Clock } from "../../rules/time/clock.js";
import { type ChatGptCredentialRepositoryOptions, type ChatGptCredentialRecord, ChatGptCredentialError, forgotten } from "../storage/configuration/chatgpt-credential-repository.js";
import { type Server, createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ChatGptSignInRequest, ChatGptAccountState } from "../../models/dashboard/chatgpt-account.js";
import { type ChatGptAuthorization, fault, ChatGptResourceClosureUnprovedError, nextChatGptLifecycle, type ChatGptAttempt,
  type ChatGptAttemptEvent, nextChatGptAttemptStep, type ChatGptAccountCode, RESOURCE, ChatGptAccountError, AUTH, PLAN_SCOPES, type ChatGptOcrRequest } from "./chatgpt-lifecycle.js";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { active, CallbackSchema, token } from "./chatgpt-transport.js";
import { privateEqual } from "../../rules/validation/private-equal.js";
import { readAccount, setDebugEvents, readAuthority, revalidateAuthority, disconnect, close } from "./chatgpt-authority.js";
import { readStatus, checkStatus, checkedModelAvailable, readAssistantModels, checkConnection, listAssistantModels } from "./chatgpt-status.js";
import { extractText, withOcrOperation } from "./chatgpt-stream.js";
import { prepareAssistantModelPreference, inferAssistant } from "./chatgpt-assistant.js";

export interface ChatGptAccountServiceOptions {
  readonly admission: RuntimeAdmission;
  readonly stateRoot: string;
  readonly clock: Clock;
  readonly fetch?: typeof fetch;
  readonly credentialHooks?: Pick<ChatGptCredentialRepositoryOptions, "afterRename">;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close(error => error === undefined ? resolve() : reject(error)));
}

export type ChatGptAccountService = ReturnType<typeof createChatGptAccountService>;

async function signIn(ctx: AccountContext, input: ChatGptSignInRequest): Promise<ChatGptAuthorization> {
  const flow = beginSignIn(ctx, input);
  const { attempt, fenced, release, finishStartup, progress, heldBy } = flow;
  try {
    const record = await ctx.repository.withLock(async transaction => {
      if (fenced()) throw fault("CHATGPT_AUTH_CANCELLED");
      const current = transaction.read();
      if (current?.session === null && current.clientId !== null) { const fresh = forgotten(current); transaction.replace(fresh, current.revision); return fresh; }
      if (current !== undefined) return current;
      const initial: ChatGptCredentialRecord = { schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`, clientId: null, registration: null, session: null };
      transaction.replace(initial, null); return initial;
    });
    if (fenced()) throw fault("CHATGPT_AUTH_CANCELLED");
    const listener = createListener(ctx, flow, record);
    const { server, finish } = listener;
    flow.setCancel(() => finish("cancel", fault("CHATGPT_AUTH_CANCELLED")));
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", () => reject(fault("CHATGPT_AUTH_UNAVAILABLE"))); server.listen(0, "127.0.0.1", resolve); });
      if (fenced()) throw fault("CHATGPT_AUTH_CANCELLED");
      progress("listening");
      const address = server.address(); if (typeof address !== "object" || address === null) throw fault("CHATGPT_AUTH_UNAVAILABLE");
      listener.redirectUri = `http://127.0.0.1:${String(address.port)}/auth/callback`;
      listener.startTimer();
      return authorization(ctx, flow, listener, record);
    } catch (error) { await finish("startup-failed", error); const held = heldBy(); if (held !== undefined) throw held; throw error; }
  } finally {
    if (attempt.step === "starting") release();
    finishStartup();
  }
}

function beginSignIn(ctx: AccountContext, input: ChatGptSignInRequest) {
  active(ctx);
  let finishStartup!: () => void;
  let cancelAttempt: (() => Promise<void>) | undefined;
  const startup = new Promise<void>(resolve => { finishStartup = resolve; });
  const custody: { unprovedClosure?: ChatGptResourceClosureUnprovedError } = {};
  const heldBy = () => custody.unprovedClosure;
  const release = () => { if (custody.unprovedClosure === undefined) ctx.lifecycle = nextChatGptLifecycle(ctx.lifecycle, { kind: "release", attempt }); };
  const attempt: ChatGptAttempt = { generation: ctx.lifecycle.epoch + 1, step: "starting", cancel: async () => {
    ctx.lifecycle = nextChatGptLifecycle(ctx.lifecycle, { kind: "cancel", attempt });
    await startup; await cancelAttempt?.();
    release();
  } };
  const admitted = nextChatGptLifecycle(ctx.lifecycle, { kind: "sign-in", attempt });
  if (typeof input.usePlan !== "boolean") throw fault("CHATGPT_AUTH_INVALID");
  ctx.lifecycle = admitted;
  const fenced = () => attempt.generation !== ctx.lifecycle.epoch || ctx.lifecycle.phase === "closed";
  const settling = () => attempt.step === "settling";
  const advance = (event: ChatGptAttemptEvent): boolean => {
    const next = nextChatGptAttemptStep(attempt.step, event);
    if (typeof next === "object") return false;
    attempt.step = next; return true;
  };
  const progress = (event: ChatGptAttemptEvent): void => { if (!advance(event)) throw fault("CHATGPT_AUTH_INVALID"); };
  return { input, attempt, custody, advance, progress, release, fenced, settling, heldBy, finishStartup, setCancel(cancel: () => Promise<void>) { cancelAttempt = cancel; } };
}

type SignInFlow = ReturnType<typeof beginSignIn>;

function createListener(ctx: AccountContext, flow: SignInFlow, record: ChatGptCredentialRecord) {
  const { advance, attempt, custody, release } = flow;
  const state = randomBytes(32).toString("base64url"), nonce = randomBytes(32).toString("base64url"), verifier = randomBytes(32).toString("base64url");
  const expiresAt = new Date(ctx.clock.nowMs() + 300_000).toISOString();
  type CompletionOutcome = { readonly state: "completed"; readonly account: ChatGptAccountState } | { readonly state: "failed"; readonly error: unknown };
  let resolveCompletion: (outcome: CompletionOutcome) => void = () => { throw fault("CHATGPT_AUTH_INVALID"); };
  const completionOutcome = new Promise<CompletionOutcome>(resolve => { resolveCompletion = resolve; });
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let redirectUri = "";
  const server: Server = createServer((req, res) => handleCallback(ctx, { flow, record, state, nonce, verifier, expiresAt, controller, redirectUri, server, finish }, req, res));
  let settlement: Promise<void> | undefined;
  function finish(event: ChatGptAttemptEvent, error?: unknown, result?: ChatGptAccountState): Promise<void> {
    if (!advance(event)) return settlement ?? Promise.resolve();
    settlement = drain(error, result);
    return settlement;
  }
  async function drain(error: unknown, result: ChatGptAccountState | undefined): Promise<void> {
    controller.abort(); if (timer !== undefined) clearTimeout(timer);
    try { await closeServer(server); }
    catch (cause) {
      custody.unprovedClosure = new ChatGptResourceClosureUnprovedError(cause);
      ctx.retainResourceClosure(custody.unprovedClosure, server, attempt);
      error = fault("CHATGPT_AUTH_UNAVAILABLE");
    }
    release();
    if (error !== undefined) resolveCompletion({ state: "failed", error });
    else if (result !== undefined) resolveCompletion({ state: "completed", account: result });
    else resolveCompletion({ state: "failed", error: fault("CHATGPT_AUTH_INVALID") });
  }
  return { server, finish, expiresAt, state, nonce, verifier, completionOutcome, get redirectUri() { return redirectUri; }, set redirectUri(value: string) { redirectUri = value; }, startTimer() {
    timer = setTimeout(() => { void finish("expire", fault("CHATGPT_AUTH_EXPIRED")); }, 300_000);
    timer.unref();
  } };
}

type Callback = { flow: SignInFlow; record: ChatGptCredentialRecord; state: string; nonce: string; verifier: string; expiresAt: string; controller: AbortController; redirectUri: string; server: Server; finish: ReturnType<typeof createListener>["finish"] };

function handleCallback(ctx: AccountContext, callbackState: Callback, req: IncomingMessage, res: ServerResponse): void {
  const { server, redirectUri, state, expiresAt, finish, record, flow: { attempt, advance } } = callbackState;
  res.setHeader("Cache-Control", "no-store"); res.setHeader("Content-Type", "text/plain; charset=utf-8");
  if (!isCallback(server, req)) { res.writeHead(400).end("Invalid callback."); return; }
  const callback = new URL(req.url, redirectUri), params = callback.searchParams;
  if ([...params.keys()].some(key => params.getAll(key).length !== 1) || !privateEqual(params.get("state"), state) || attempt.step !== "listening") { res.writeHead(400).end("Invalid callback."); return; }
  const refuse = (text: string, event: "expire" | "callback-error", code: ChatGptAccountCode) => { res.writeHead(400).end(text); void finish(event, fault(code)); };
  if (ctx.clock.nowMs() >= Date.parse(expiresAt)) { refuse("Sign-in expired.", "expire", "CHATGPT_AUTH_EXPIRED"); return; }
  const parsed = CallbackSchema.safeParse(Object.fromEntries(params));
  if (!parsed.success) { refuse("Invalid callback.", "callback-error", "CHATGPT_AUTH_INVALID"); return; }
  const answer = parsed.data;
  if ("error" in answer) { refuse("Sign-in refused.", "callback-error", answer.error === "access_denied" ? "CHATGPT_AUTH_CANCELLED" : "CHATGPT_AUTH_INVALID"); return; }
  const code = answer.code, clientId = record.clientId ?? answer.client_id;
  if (clientId === undefined || !/^oaiapp_[A-Za-z0-9_-]+$/u.test(clientId) || answer.client_id !== undefined && answer.client_id !== clientId) {
    refuse("Invalid callback.", "callback-error", "CHATGPT_AUTH_INVALID"); return;
  }
  advance("callback-accepted"); res.writeHead(200).end("Sign-in received. Return to Relay.");
  void exchangeCode(ctx, callbackState, clientId, code);
}

function isCallback(server: Server, req: IncomingMessage): req is IncomingMessage & { url: string } {
  const address = server.address();
  return !(typeof address !== "object" || address === null || req.method !== "GET" || req.headers.host !== `127.0.0.1:${String(address.port)}`
    || req.socket.remoteAddress !== "127.0.0.1" || req.url === undefined || !req.url.startsWith("/auth/callback?"));
}

async function exchangeCode(ctx: AccountContext, callback: Callback, clientId: string, code: string) {
  const { record, finish, controller, nonce, verifier, redirectUri, flow: { attempt, input, settling, progress } } = callback;
  try {
    const registered = await ctx.repository.withLock(async transaction => {
      if (attempt.generation !== ctx.lifecycle.epoch || settling()) throw fault("CHATGPT_AUTH_CANCELLED");
      if (record.clientId !== null) return record;
      const next = { ...record, clientId, revision: record.revision + 1 };
      transaction.replace(next, record.revision); return next;
    });
    const result = await token(ctx, { form: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE }), clientId, usePlan: input.usePlan, nonce, signal: controller.signal });
    if (record.registration !== null && result.registration.subject !== record.registration.subject || attempt.generation !== ctx.lifecycle.epoch || settling()) throw fault("CHATGPT_AUTH_INVALID");
    await ctx.repository.withLock(async transaction => {
      if (attempt.generation !== ctx.lifecycle.epoch || settling()) throw fault("CHATGPT_AUTH_CANCELLED");
      transaction.replace({ ...registered, ...result, revision: registered.revision + 1 }, registered.revision);
      progress("session-stored");
    });
    await finish("settle-ok", undefined, readAccount(ctx));
  } catch (error) { await finish("callback-error", error instanceof ChatGptAccountError || error instanceof ChatGptCredentialError ? error : fault("CHATGPT_AUTH_INVALID")); }
}

function authorization(ctx: AccountContext, flow: SignInFlow, listener: ReturnType<typeof createListener>, record: ChatGptCredentialRecord): ChatGptAuthorization {
  const { input, custody, attempt } = flow;
  const { state, nonce, verifier, expiresAt, redirectUri, completionOutcome } = listener;
  let completion: Promise<ChatGptAccountState> | undefined;
  const url = new URL(`${AUTH}/api/accounts/authorize`);
  const parameters = { client_id: record.clientId === null ? "dynamic_agent_client" : record.clientId, ext_agent_host_id: record.hostId, response_type: "code", redirect_uri: redirectUri,
    scope: ["openid", "profile", "email", ...(input.usePlan ? PLAN_SCOPES : [])].join(" "), resource: RESOURCE, state, nonce,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") };
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  if (record.clientId === null) url.searchParams.set("agent_name_hint", "Relay");
  if (record.registration !== null) url.searchParams.set("login_hint", record.registration.email);
  if (input.usePlan && record.session !== null && (!record.session.usePlan || !PLAN_SCOPES.every(scope => record.session?.scopes.includes(scope))))
    url.searchParams.set("prompt", "consent");
  return { authorizationUrl: url.href, expiresAt, get completion() {
    if (completion === undefined) completion = completionOutcome.then(outcome => {
      if (outcome.state === "failed") throw outcome.error;
      return outcome.account;
    });
    return completion;
  }, get signingIn() { return custody.unprovedClosure === undefined && ctx.lifecycle.phase === "signing-in" && ctx.lifecycle.attempt === attempt; },
  get held() { return custody.unprovedClosure !== undefined; },
  async cancel() { await attempt.cancel(); if (custody.unprovedClosure !== undefined) throw custody.unprovedClosure; } };
}

export function createChatGptAccountService(options: ChatGptAccountServiceOptions) {
  const ctx = createAccountContext(options, () => ({
    transport: options.fetch ?? fetch,
    transportSource: () => options.fetch === undefined ? "native" : "injected",
  }));
  return Object.freeze({
    setDebugEvents: setDebugEvents.bind(null, ctx),
    readAccount: readAccount.bind(null, ctx),
    readStatus: readStatus.bind(null, ctx),
    checkStatus: checkStatus.bind(null, ctx),
    checkedModelAvailable: checkedModelAvailable.bind(null, ctx),
    readAssistantModels: readAssistantModels.bind(null, ctx),
    checkConnection: checkConnection.bind(null, ctx),
    readAuthority: readAuthority.bind(null, ctx),
    revalidateAuthority: revalidateAuthority.bind(null, ctx),
    signIn: signIn.bind(null, ctx),
    signOut: disconnect.bind(null, ctx),
    extractText: extractText.bind(null, ctx),
    withOcrOperation<T>(readPage: (operation: Readonly<{
  assertCurrent(this: void): void;
  extractText(input: ChatGptOcrRequest, signal?: AbortSignal): Promise<{ readonly text: string; readonly model: string; readonly responseId: string }>;
}>) => Promise<T>, signal?: AbortSignal, assertCurrent?: () => void): Promise<T> { return withOcrOperation(ctx, readPage, signal, assertCurrent); },
    listAssistantModels: listAssistantModels.bind(null, ctx),
    prepareAssistantModelPreference: prepareAssistantModelPreference.bind(null, ctx),
    inferAssistant: inferAssistant.bind(null, ctx),
    close: close.bind(null, ctx),
  });
}

export { ChatGptAccountError, ChatGptResourceClosureUnprovedError, ChatGptDeliveryUncertainError, type ChatGptAuthorization, type ChatGptAttemptStep, type ChatGptAttemptEvent, type ChatGptAttempt, type ChatGptLifecycle, type ChatGptLifecycleEvent, nextChatGptAttemptStep, nextChatGptLifecycle, ChatGptOcrRequestSchema, type ChatGptOcrRequest, type ChatGptAccountAuthority } from "./chatgpt-lifecycle.js";
