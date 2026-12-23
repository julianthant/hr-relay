import type { Context } from "hono";
import type { ChatGptOcrTestService } from "../../../accounts/chatgpt-ocr-test.js";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { Clock } from "../../../../rules/time/clock.js";
import { ChatGptAccountError, type ChatGptAccountService, type ChatGptAuthorization } from "../../../accounts/chatgpt-account-service.js";
import { ChatGptCredentialError } from "../../../storage/configuration/chatgpt-credential-repository.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import { AssistantAccessChangeSchema, AssistantAccessViewSchema, type AssistantAccessView, AssistantKeyChangeSchema, type AssistantKeyChange,
  ChatGptAccountStatusSchema, ChatGptAttemptIdSchema, ChatGptCancelResultSchema, ChatGptConnectionCheckRequestSchema, ChatGptEmptyRequestSchema,
  ChatGptOcrTestResultSchema, ChatGptSignInCompletionSchema, ChatGptSignOutResultSchema, ChatGptSignInRequestSchema, ChatGptSignInStartResultSchema,
  type ChatGptAccountStatus, type ChatGptSignInCompletion } from "../../../../models/dashboard/chatgpt-account.js";
import { operatorMutationIngressGuard } from "./operator-mutation-ingress.js";
import type { DashboardApp } from "./api-types.js";
import type { ShellRouteDeps } from "./shell-types.js";
import { readBoundedUpload } from "./bounded-upload.js";
import { wireError } from "./failure-status.js";

const KEY_REQUEST_MAX_BYTES = 8 * 1024;

export interface ChatGptAccountRouteDeps {
  readonly debugEvents?: ShellRouteDeps["debugEvents"];
  readonly chatGptAccount?: Pick<ChatGptAccountService, "checkStatus" | "signIn" | "signOut" | "readStatus">;
  readonly assistantAccess?: { read(): AssistantAccessView; set(input: z.infer<typeof AssistantAccessChangeSchema>): AssistantAccessView | undefined;
    changeKey(change: AssistantKeyChange, signal?: AbortSignal): Promise<AssistantAccessView> };
  readonly chatGptOcrModel?: string;
  readonly chatGptOcrTest?: ChatGptOcrTestService;
}
function failure(error: unknown, dispatched = false, unknownCode: ErrorCatalogCode = "CHATGPT_AUTH_UNAVAILABLE") {
  const known = error instanceof ChatGptAccountError || error instanceof ChatGptCredentialError;
  const code: ErrorCatalogCode = known ? error.code : unknownCode;
  return { state: code === "CHATGPT_CREDENTIAL_UNCERTAIN" || code === "CHATGPT_RESOURCE_CLOSURE_UNPROVED" || !known && dispatched ? "uncertain" as const : "refused" as const, code, message: ERROR_CATALOG[code].text };
}

async function waitForCompletion(completion: Promise<ChatGptSignInCompletion>, signal: AbortSignal): Promise<ChatGptSignInCompletion> {
  signal.throwIfAborted();
  let abort = (): void => undefined;
  const cancelled = new Promise<void>(resolve => { abort = () => resolve(); })
    .then(() => { signal.throwIfAborted(); return completion; });
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    const result = await Promise.race([completion, cancelled]);
    signal.throwIfAborted();
    return result;
  }
  finally { signal.removeEventListener("abort", abort); }
}

type AccountDeps = ChatGptAccountRouteDeps & { readonly clock: Clock };
type AccountSession = ReturnType<typeof accountSession>;

function accountSession(deps: AccountDeps) {
  let latest: { id: string; authorization: ChatGptAuthorization; completion: Promise<ChatGptSignInCompletion>;
    loggingFailure?: { cause: unknown } } | undefined;
  const service = () => {
    if (deps.chatGptAccount === undefined) throw new ChatGptAccountError("CHATGPT_AUTH_UNAVAILABLE");
    return deps.chatGptAccount;
  };
  const attempt = (id: string) => {
    if (!ChatGptAttemptIdSchema.safeParse(id).success || latest?.id !== id) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
    return latest;
  };
  const statusBody = async (read: () => ChatGptAccountStatus | Promise<ChatGptAccountStatus>): Promise<ChatGptAccountStatus> => {
    try {
      const status = await read(), account = status.account;
      return ChatGptAccountStatusSchema.parse({ ...status, assistantAccess: deps.assistantAccess?.read(), account: latest?.authorization.signingIn === true
        ? { state: "signing-in", attemptId: latest.id, expiresAt: latest.authorization.expiresAt, authorizationUrl: latest.authorization.authorizationUrl, account } : account });
    } catch (error) {
      const result = failure(error, true, "CHATGPT_CONNECTION_FAILED");
      return ChatGptAccountStatusSchema.parse({
        assistantAccess: deps.assistantAccess?.read(),
        account: { state: "unavailable", code: result.code, message: result.message },
        connection: { state: result.state, checkedAt: deps.clock.now().toISOString(), failureCode: result.code },
        usage: { state: "unavailable", reason: result.code === "CHATGPT_SERVICE_CLOSED" ? "closed" : "unavailable" },
      });
    }
  };
  return { service, attempt, statusBody, get latest() { return latest; }, set latest(value) { latest = value; } };
}

export function registerChatGptAccountRoutes(app: DashboardApp, deps: AccountDeps): void {
  const session = accountSession(deps);
  const { service, statusBody, attempt } = session;
  app.get("/api/v1/settings/chatgpt-account", async c => {
    c.header("Cache-Control", "no-store");
    return c.json(await statusBody(() => service().readStatus()));
  });
  app.use("/api/v1/settings/chatgpt-account/assistant-access", operatorMutationIngressGuard);
  app.post("/api/v1/settings/chatgpt-account/assistant-access", c => saveAccess(c, deps));
  app.use("/api/v1/settings/chatgpt-account/assistant-key", operatorMutationIngressGuard);
  app.post("/api/v1/settings/chatgpt-account/assistant-key", c => changeKey(c, deps));
  app.use("/api/v1/settings/chatgpt-account/check", operatorMutationIngressGuard);
  app.post("/api/v1/settings/chatgpt-account/check", c => checkConnection(c, deps, session));
  app.post("/api/v1/settings/chatgpt-account/sign-in", c => signIn(c, deps, session));
  app.get("/api/v1/settings/chatgpt-account/sign-in/:attemptId", async c => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("attemptId");
    try {
      const current = attempt(id), completion = await waitForCompletion(current.completion, c.req.raw.signal);
      if (current.loggingFailure !== undefined) return c.json(wireError("LOGGING_UNAVAILABLE", ERROR_CATALOG.LOGGING_UNAVAILABLE.text, false), 500);
      return c.json(completion);
    }
    catch (error) {
      return c.json(failure(error), 400);
    }
  });
  app.post("/api/v1/settings/chatgpt-account/sign-in/:attemptId/cancel", async c => {
    c.header("Cache-Control", "no-store");
    let dispatched = false;
    try {
      if (!ChatGptEmptyRequestSchema.safeParse(await c.req.json()).success) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
      const current = attempt(c.req.param("attemptId"));
      if (!current.authorization.signingIn && !current.authorization.held) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
      dispatched = true;
      await current.authorization.cancel();
      return c.json(ChatGptCancelResultSchema.parse({ state: "cancelled", attemptId: current.id }));
    } catch (error) { return c.json(ChatGptCancelResultSchema.parse(failure(error, dispatched))); }
  });
  app.use("/api/v1/settings/chatgpt-account/sign-out", operatorMutationIngressGuard);
  app.post("/api/v1/settings/chatgpt-account/sign-out", c => signOut(c, session));
  app.use("/api/v1/settings/chatgpt-account/test-ocr", operatorMutationIngressGuard);
  app.post("/api/v1/settings/chatgpt-account/test-ocr", c => testOcr(c, deps));
}

async function saveAccess(c: Context, deps: AccountDeps) {
  c.header("Cache-Control", "no-store");
  if (deps.assistantAccess === undefined) return c.notFound();
  const invalid = "CHATGPT_AUTH_INVALID";
  let input: unknown;
  try { input = await c.req.json(); } catch { return c.json(wireError(invalid, ERROR_CATALOG[invalid].text, false), 400); }
  const parsed = AssistantAccessChangeSchema.safeParse(input);
  if (!parsed.success) return c.json(wireError(invalid, ERROR_CATALOG[invalid].text, false), 400);
  const saved = deps.assistantAccess.set(parsed.data);
  return saved === undefined ? c.json(wireError("CHATGPT_AUTH_UNAVAILABLE", ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text, false), 409)
    : c.json(AssistantAccessViewSchema.parse(saved));
}

async function changeKey(c: Context, deps: AccountDeps) {
  c.header("Cache-Control", "no-store");
  if (deps.assistantAccess === undefined) return c.notFound();
  const unreadable = wireError("CHATGPT_KEY_REFUSED", ERROR_CATALOG.CHATGPT_KEY_REFUSED.text, false);
  try {
    const bytes = await readBoundedUpload(c.req.raw.body, KEY_REQUEST_MAX_BYTES);
    if (bytes === undefined) return c.json(unreadable, 400);
    let input: unknown;
    try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return c.json(unreadable, 400); }
    const change = AssistantKeyChangeSchema.safeParse(input);
    if (!change.success) throw new ChatGptAccountError("CHATGPT_KEY_REFUSED");
    return c.json(AssistantAccessViewSchema.parse(await deps.assistantAccess.changeKey(change.data, c.req.raw.signal)));
  } catch (error) {
    const { code, message } = failure(error, false, "CHATGPT_KEY_UNSAVED");
    return c.json(wireError(code, message, false), code === "CHATGPT_KEY_REFUSED" ? 422 : 503);
  }
}

async function checkConnection(c: Context, deps: AccountDeps, session: AccountSession) {
  c.header("Cache-Control", "no-store");
  return c.json(await session.statusBody(async () => {
    let input: unknown;
    try { input = await c.req.json(); } catch { throw new ChatGptAccountError("CHATGPT_AUTH_INVALID"); }
    const parsed = ChatGptConnectionCheckRequestSchema.safeParse(input);
    if (!parsed.success) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
    const ocrModel = parsed.data.fresh === true ? deps.chatGptOcrModel : undefined;
    return session.service().checkStatus(c.req.raw.signal, { ...parsed.data, ...(ocrModel === undefined ? {} : { ocrModel }) });
  }));
}

async function signIn(c: Context, deps: AccountDeps, session: AccountSession) {
  c.header("Cache-Control", "no-store");
  let dispatched = false;
  try {
    const parsed = ChatGptSignInRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
    const accountService = session.service();
    dispatched = true;
    const authorization = await accountService.signIn(parsed.data), id = randomUUID();
    const parsedResult = ChatGptSignInStartResultSchema.safeParse({ state: "started", attemptId: id, authorizationUrl: authorization.authorizationUrl, expiresAt: authorization.expiresAt });
    if (!parsedResult.success) { await authorization.cancel(); throw new ChatGptAccountError("CHATGPT_AUTH_INVALID"); }
    const result = parsedResult.data;
    const current: NonNullable<AccountSession["latest"]> = { id, authorization, completion: authorization.completion.then(account => ChatGptSignInCompletionSchema.parse({ state: "completed", attemptId: id, account }))
      .catch(error => {
        const result = failure(error, true);
        try {
          deps.debugEvents?.emit({ category: "http", phase: "failed", correlationId: id, area: "chatgpt-sign-in",
            code: result.code, reason: "authorization-failed" });
        } catch (loggingError) { current.loggingFailure = { cause: loggingError }; }
        return ChatGptSignInCompletionSchema.parse({ ...result, attemptId: id });
      }) };
    session.latest = current;
    return c.json(result);
  } catch (error) { return c.json(ChatGptSignInStartResultSchema.parse(failure(error, dispatched))); }
}

async function signOut(c: Context, session: AccountSession) {
  c.header("Cache-Control", "no-store");
  let dispatched = false;
  try {
    if (!ChatGptEmptyRequestSchema.safeParse(await c.req.json()).success) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
    if (session.latest?.authorization.signingIn === true) throw new ChatGptAccountError("CHATGPT_AUTH_BUSY");
    const accountService = session.service();
    dispatched = true;
    return c.json(ChatGptSignOutResultSchema.parse(await accountService.signOut()));
  } catch (error) { return c.json(ChatGptSignOutResultSchema.parse(failure(error, dispatched))); }
}

async function testOcr(c: Context, deps: AccountDeps) {
  c.header("Cache-Control", "no-store");
  try {
    if (!ChatGptEmptyRequestSchema.safeParse(await c.req.json()).success) throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
    if (deps.chatGptOcrTest === undefined) throw new ChatGptAccountError("CHATGPT_AUTH_UNAVAILABLE");
    return c.json(ChatGptOcrTestResultSchema.parse(await deps.chatGptOcrTest.testOcr(c.req.raw.signal)));
  } catch (error) { return c.json(ChatGptOcrTestResultSchema.parse(failure(error))); }
}
