import { type ChatGptAccountStatus, ChatGptAccountStatusSchema, chatGptConnectionCurrent, ChatGptCheckedConnectionSchema } from "../../models/dashboard/chatgpt-account.js";
import type { AccountContext } from "./chatgpt-context.js";
import { type InferenceOperation, consumeInferenceResponse, rejectPlanResponse, beginInference, inferenceAuthority } from "./chatgpt-inference.js";
import type { ChatGptInferenceDiagnostic } from "../../models/events/timeline.js";
import { fault, RESOURCE, MODEL_CATALOG_MAX_BYTES, ChatGptResourceClosureUnprovedError, type ChatGptAccountAuthority, ChatGptAccountError } from "./chatgpt-lifecycle.js";
import { request, boundedJson, active } from "./chatgpt-transport.js";
import { z } from "zod";
import { AssistantInferenceRequestSchema, AssistantModelCatalogSchema, type AssistantModelCatalog } from "../../models/dashboard/assistant.js";
import { recordFailure, assertResourceClosure, observeAccount, SIGNING_OUT_ACCOUNT, usageStatus, revalidateAuthority } from "./chatgpt-authority.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { ChatGptCredentialError } from "../storage/configuration/chatgpt-credential-repository.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";

export interface StatusCheck {
    readonly key: string;
    readonly controller: AbortController;
    readonly result: Promise<ChatGptAccountStatus>;
    readers: number;
  }

export async function readModelCatalog(ctx: AccountContext, operation: InferenceOperation, signal?: AbortSignal, purpose: "assistant" | "account" = "assistant") {
  const failureCode = purpose === "account" ? "CHATGPT_CONNECTION_FAILED" : "CHATGPT_MODELS_UNAVAILABLE";
  const diagnostic: ChatGptInferenceDiagnostic = { operation: purpose, path: "catalog-request", contentType: "missing", providerCode: "none" };
  try {
    operation.assertCurrent();
    const session = operation.credentials.session;
    if (session === null) throw fault("CHATGPT_PLAN_DISABLED");
    const response = await request(ctx, { url: `${RESOURCE}/models`, init: { headers: { Authorization: `Bearer ${session.accessToken}` } }, signal, diagnostic });
    return await consumeInferenceResponse(ctx, response, async () => {
      operation.assertCurrent();
      if (!response.ok) await rejectPlanResponse(ctx, { response, operation, diagnostic, failureCode: purpose === "account" ? failureCode : "CHATGPT_OCR_FAILED" });
      diagnostic.path = "catalog-body";
      const body = await boundedJson(response, diagnostic, failureCode, MODEL_CATALOG_MAX_BYTES);
      diagnostic.path = "catalog-schema";
      const parsed = z.object({ models: z.array(z.object({ slug: AssistantInferenceRequestSchema.shape.model,
        display_name: z.string().min(1).max(256), visibility: z.string().min(1).max(64) })).max(256) }).safeParse(body);
      if (!parsed.success) throw fault(failureCode);
      const catalog = parsed.data;
      operation.assertCurrent();
      const visible = AssistantModelCatalogSchema.safeParse({ models: catalog.models.filter(model => model.visibility === "list")
        .map(model => ({ slug: model.slug, displayName: model.display_name })) });
      if (!visible.success) throw fault(failureCode);
      ctx.observedCatalog = { catalog: visible.data, epoch: operation.epoch, clientId: operation.credentials.clientId };
      return { catalog: visible.data, modelSlugs: catalog.models.map(model => model.slug) };
    });
  } catch (error) { if (error instanceof ChatGptResourceClosureUnprovedError) diagnostic.path = "resource-closure"; recordFailure(ctx, error, diagnostic, { method: "GET", route: "/v1/models" }); throw error; }
}

async function checkedConnection(ctx: AccountContext, signal?: AbortSignal, entryAuthority?: ChatGptAccountAuthority) {
  let operation: InferenceOperation | undefined, authority = entryAuthority;
  try {
    assertResourceClosure(ctx);
    operation = await beginInference(ctx, signal, undefined, "account");
    authority = operation.authority;
    const { modelSlugs } = await readModelCatalog(ctx, operation, signal, "account");
    assertResourceClosure(ctx);
    operation.assertCurrent();
    authority = operation.authority;
    return { state: "completed" as const, checkedAt: IsoInstantSchema.parse(ctx.clock.now().toISOString()), authority, modelSlugs };
  } catch (error) {
    authority = (error instanceof Error ? ctx.writtenAuthorities.get(error) : undefined) ?? operation?.authority ?? authority;
    return { state: "failed" as const, error: error instanceof ChatGptAccountError && error.code === "CHATGPT_OCR_CANCELLED"
      ? fault("CHATGPT_CONNECTION_CANCELLED") : error, authority };
  } finally { operation?.close(); }
}

export async function checkConnection(ctx: AccountContext, signal?: AbortSignal): Promise<{ readonly checkedAt: string }> {
  const result = await checkedConnection(ctx, signal);
  if (result.state === "failed") throw result.error;
  return Object.freeze({ checkedAt: result.checkedAt });
}

function statusKey(authority: ChatGptAccountAuthority): string { return JSON.stringify([authority.revision, authority.attemptGeneration, authority.availability]); }

function observeStatus(ctx: AccountContext) {
  active(ctx); ctx.options.admission.assertProfileRuntime(); assertResourceClosure(ctx);
  return observeAccount(ctx, ctx.options.admission);
}

export function readStatus(ctx: AccountContext): ChatGptAccountStatus {
  const { account, authority } = observeStatus(ctx);
  return ChatGptAccountStatusSchema.parse(ctx.cachedStatus?.key === statusKey(authority) ? ctx.cachedStatus.value
    : { account: ctx.lifecycle.phase === "signing-out" ? SIGNING_OUT_ACCOUNT : account, connection: { state: "unchecked", checkedAt: null, failureCode: null }, usage: usageStatus(authority.availability) });
}

export function checkedModelAvailable(ctx: AccountContext, model: string): boolean {
  const { authority } = observeStatus(ctx);
  return ctx.cachedStatus?.key === statusKey(authority) && ctx.cachedStatus.value.usage.state === "available"
    && chatGptConnectionCurrent(ctx.cachedStatus.value.connection, ctx.clock.nowMs()) && ctx.cachedStatus.modelSlugs.includes(model);
}

export function readAssistantModels(ctx: AccountContext): AssistantModelCatalog {
  const { record, authority } = observeStatus(ctx);
  if (ctx.observedCatalog === undefined || authority.availability !== "available" || ctx.observedCatalog.epoch !== authority.attemptGeneration
    || ctx.observedCatalog.clientId !== record?.clientId) throw fault("CHATGPT_MODELS_UNAVAILABLE");
  return AssistantModelCatalogSchema.parse(ctx.observedCatalog.catalog);
}

export async function checkStatus(ctx: AccountContext, signal?: AbortSignal, checkOptions?: Readonly<{ fresh?: true | undefined; ocrModel?: string }>): Promise<ChatGptAccountStatus> {
  const isCancelled = () => signal?.aborted === true;
  const project = ({ value, modelSlugs }: NonNullable<typeof ctx.cachedStatus>) => ChatGptAccountStatusSchema.parse(checkOptions?.ocrModel === undefined
    ? value : { ...value, ocrModelAvailable: modelSlugs.includes(checkOptions.ocrModel) });
  if (isCancelled()) throw fault("CHATGPT_CONNECTION_CANCELLED");
  const before = observeStatus(ctx).authority, key = statusKey(before);
  if (checkOptions?.fresh !== true && ctx.cachedStatus?.key === key && chatGptConnectionCurrent(ctx.cachedStatus.value.connection, ctx.clock.nowMs()))
    return project(ctx.cachedStatus);
  const shared = sharedCheck(ctx, before, key);
  shared.readers++;
  let abort: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(fault("CHATGPT_CONNECTION_CANCELLED")); });
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (isCancelled()) abort();
    const result = await Promise.race([shared.result, cancelled]);
    if (isCancelled()) throw fault("CHATGPT_CONNECTION_CANCELLED");
    const current = observeStatus(ctx).authority;
    if (ctx.cachedStatus?.value !== result || ctx.cachedStatus.key !== statusKey(current)) throw fault("CHATGPT_CONNECTION_CANCELLED");
    return project(ctx.cachedStatus);
  } finally {
    signal?.removeEventListener("abort", abort);
    if (--shared.readers === 0) shared.controller.abort();
  }
}

export async function listAssistantModels(ctx: AccountContext, signal?: AbortSignal) {
  const cancelled = () => signal?.aborted === true;
  active(ctx);
  if (cancelled()) throw fault("CHATGPT_OCR_CANCELLED");
  const operation = await beginInference(ctx, signal, undefined, "assistant");
  try {
    const session = operation.credentials.session;
    if (session === null) throw fault("CHATGPT_PLAN_DISABLED");
    const authority = await inferenceAuthority(ctx, operation.credentials, operation.epoch);
    if (!revalidateAuthority(ctx, authority)) throw fault(authority.availability === "limit-reached" ? "CHATGPT_USAGE_LIMIT" : "CHATGPT_USAGE_UNAVAILABLE");
    const { catalog } = await readModelCatalog(ctx, operation, signal);
    operation.assertCurrent();
    return Object.freeze({ catalog, authority });
  } finally { operation.close(); }
}

async function runStatusCheck(ctx: AccountContext, before: ChatGptAccountAuthority, controller: AbortController): Promise<ChatGptAccountStatus> {
  let connection: z.infer<typeof ChatGptCheckedConnectionSchema>;
  const checked = before.availability === "pending"
    ? { state: "failed" as const, error: fault("CHATGPT_AUTH_BUSY"), authority: before }
    : await checkedConnection(ctx, controller.signal, before);

  if (checked.state === "completed") {
    connection = { state: "completed", checkedAt: checked.checkedAt, failureCode: null };
  } else {
    const error = checked.error;
    if (controller.signal.aborted || error instanceof ChatGptAccountError && ["CHATGPT_CONNECTION_CANCELLED", "CHATGPT_OCR_CANCELLED"].includes(error.code)) throw fault("CHATGPT_CONNECTION_CANCELLED");
    const known = error instanceof ChatGptAccountError || error instanceof ChatGptCredentialError;
    const code = known ? error.code : "CHATGPT_CONNECTION_FAILED";
    connection = ChatGptCheckedConnectionSchema.parse({ state: !known || code === "CHATGPT_CREDENTIAL_UNCERTAIN" || code === "CHATGPT_RESOURCE_CLOSURE_UNPROVED" ? "uncertain" : "refused",
      checkedAt: ctx.clock.now().toISOString(), failureCode: code });
  }
  return publishStatus(ctx, { before, controller, checked, connection });
}

function publishStatus(ctx: AccountContext, { before, controller, checked, connection }: { before: ChatGptAccountAuthority; controller: AbortController; checked: Awaited<ReturnType<typeof checkedConnection>>; connection: z.infer<typeof ChatGptCheckedConnectionSchema> }) {
  const settled = checked.authority;
  active(ctx); ctx.options.admission.assertProfileRuntime(); assertResourceClosure(ctx);
  const { account: observedAccount, authority: current } = observeAccount(ctx, ctx.options.admission);
  if (controller.signal.aborted || settled === undefined || current.attemptGeneration !== before.attemptGeneration
    || current.revision !== settled.revision || current.attemptGeneration !== settled.attemptGeneration) throw fault("CHATGPT_CONNECTION_CANCELLED");
  const rejectedAvailability = matchesRejection(checked, current);
  if (statusKey(current) !== statusKey(settled) && !rejectedAvailability) throw fault("CHATGPT_CONNECTION_CANCELLED");
  let account = observedAccount;
  if (connection.state !== "completed" && ["CHATGPT_AUTH_UNAVAILABLE", "CHATGPT_AUTH_INVALID", "CHATGPT_CREDENTIAL_UNAVAILABLE", "CHATGPT_CREDENTIAL_UNCERTAIN"].includes(connection.failureCode)) {
    account = { state: "unavailable", code: connection.failureCode, message: ERROR_CATALOG[connection.failureCode].text };
  } else {
    active(ctx);
    if (ctx.lifecycle.phase === "signing-out") account = SIGNING_OUT_ACCOUNT;
  }
  const value = ChatGptAccountStatusSchema.parse({ account, connection, usage: usageStatus(current.availability) });
  ctx.cachedStatus = { key: statusKey(current), value, modelSlugs: checked.state === "completed" ? checked.modelSlugs : [] };
  return value;
}

function sharedCheck(ctx: AccountContext, before: ChatGptAccountAuthority, key: string): StatusCheck {
  let shared = ctx.statusCheck;
  if (shared === undefined || shared.key !== key || shared.controller.signal.aborted) {
    const controller = new AbortController();
    const check: StatusCheck = { key, controller, readers: 0, result: runStatusCheck(ctx, before, controller) };
    ctx.statusCheck = check;
    const clearCheck = () => { if (ctx.statusCheck === check) ctx.statusCheck = undefined; };
    void check.result.then(clearCheck, clearCheck);
    shared = check;
  }
  return shared;
}

function matchesRejection(checked: Awaited<ReturnType<typeof checkedConnection>>, current: ChatGptAccountAuthority): boolean {
  return checked.state === "failed" && checked.error instanceof ChatGptAccountError
    && (checked.error.code === "CHATGPT_ACCOUNT_EXPIRED" && current.availability === "expired"
      || checked.error.code === "CHATGPT_PLAN_DISABLED" && current.availability === "unavailable");
}
