import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AssistantModelSlugSchema, assistantModelLabel, type AssistantModelPreference } from "../../models/config/assistant-model-preference.js";
import type { RuntimeProfile } from "../../models/config/define-runtime-isolation.js";
import { ASSISTANT_CONTEXT_MEDIA_MAX_BYTES, ASSISTANT_REQUEST_MAX_BYTES, AssistantInferenceRequestSchema,
  AssistantInferenceResultSchema, AssistantModelCatalogSchema, assistantInputMedia, assistantUserParts,
  type AssistantInferenceRequest, type AssistantModelCatalog } from "../../models/dashboard/assistant.js";
import { AssistantCallUsageSchema } from "../../models/dashboard/assistant-usage.js";
import { chatGptConnectionCurrent, type AssistantAccessChangeSchema, type AssistantAccessView, type AssistantKeyChange, type ChatGptAccountStatus } from "../../models/dashboard/chatgpt-account.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { systemClock, type Clock } from "../../rules/time/clock.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { ChatGptAccountError, ChatGptDeliveryUncertainError, ChatGptOcrRequestSchema, ChatGptResourceClosureUnprovedError, type ChatGptAccountAuthority,
  type ChatGptOcrRequest } from "./chatgpt-account-service.js";
import { prepareModelPreference, routeAssistantAccount, routeOcrAccount, type AccessSelection, type AssistantAccount, type OcrAccount,
  type SubscriptionAccount } from "./assistant-access-router.js";
import { isApiKey, readApiKey, writeApiKey, type ApiKeyState } from "./assistant-api-key-file.js";

const API = "https://api.openai.com/v1";
const PublicModelList = z.object({ data: z.array(z.object({ id: z.string() })) });
const PublicResponse = z.object({ id: z.string().min(1).max(256), model: z.string(), status: z.enum(["completed", "failed", "incomplete"]),
  output: z.array(z.unknown()), usage: z.unknown().optional() });
const PublicOcrOutput = z.array(z.discriminatedUnion("type", [
  z.object({ type: z.literal("reasoning") }),
  z.object({ type: z.literal("message"), role: z.literal("assistant"), status: z.literal("completed"),
    content: z.tuple([z.object({ type: z.literal("output_text"), text: z.string().min(1) })]) }),
])).min(1).max(32);
const PublicUsage = z.object({ input_tokens: z.unknown(), output_tokens: z.unknown(), total_tokens: z.unknown() });
const PublicError = z.object({ error: z.object({ code: z.string().nullish() }) });

type OcrOperation = Parameters<Parameters<OcrAccount["withOcrOperation"]>[0]>[0];
type ApiKeyAccountOptions = { keyFile?: string; fetch?: typeof fetch; clock?: Clock; retainOcrClosure?: (error: ChatGptResourceClosureUnprovedError) => void;
  ocrClosure?: { failure?: ChatGptResourceClosureUnprovedError } };
type KeyAccount = AssistantAccount & OcrAccount;

const KEY_CHECK_DEADLINE_MS = 20_000;
const keyFilePath = (options: ApiKeyAccountOptions) => options.keyFile ?? join(homedir(), ".config", "relay", "openai-api-key.env");

async function readJson(response: Response): Promise<unknown> {
  if (response.body === null) throw new Error("openai-response-body-missing");
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 2 * 1024 * 1024) { await reader.cancel(); throw new Error("openai-response-body-limit"); }
      chunks.push(chunk.value);
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return value;
  } finally { reader.releaseLock(); }
}

function publicUsage(usage: unknown) {
  const reported = PublicUsage.safeParse(usage);
  const measured = reported.success ? AssistantCallUsageSchema.safeParse({ state: "measured", inputTokens: reported.data.input_tokens,
    outputTokens: reported.data.output_tokens, totalTokens: reported.data.total_tokens }) : undefined;
  return measured?.success ? measured.data : { state: "unavailable", reason: usage == null ? "missing" : "invalid" };
}

function completedResponse(body: unknown, model: string) {
  const parsed = PublicResponse.safeParse(body);
  if (!parsed.success) throw new ChatGptDeliveryUncertainError("CHATGPT_OCR_INCOMPLETE");
  const response = parsed.data;
  if (response.status !== "completed") throw new ChatGptAccountError(response.status === "failed" ? "CHATGPT_OCR_FAILED" : "CHATGPT_OCR_INCOMPLETE");
  const isSnapshot = response.model.startsWith(`${model}-`) && /^\d{4}-\d{2}-\d{2}$/u.test(response.model.slice(model.length + 1));
  if (response.model !== model && !isSnapshot) throw new ChatGptAccountError("CHATGPT_OCR_INCOMPLETE");
  return response;
}

function completedInference(body: unknown, request: AssistantInferenceRequest, key: string) {
  const response = completedResponse(body, request.model);
  const result = AssistantInferenceResultSchema.safeParse({ responseId: response.id, model: request.model, output: response.output, usage: publicUsage(response.usage) });
  if (!result.success) throw new ChatGptAccountError("CHATGPT_OCR_INCOMPLETE");
  const answers = result.data.output.filter(item => item.type !== "reasoning");
  const answer = answers[0];
  if (answers.length !== 1 || answer === undefined) throw new ChatGptAccountError("CHATGPT_OCR_INCOMPLETE");
  if (answer.type === "function_call") {
    const namespace = request.tools.find(tool => tool.name === answer.namespace);
    if (namespace?.tools.some(tool => tool.name === answer.name) !== true) throw new ChatGptAccountError("CHATGPT_OCR_INCOMPLETE");
  }
  if (answer.type === "message" && answer.content.map(part => part.text).join("").includes(key)) throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
  return result.data;
}

function providerRefusal(status: number, value: unknown, inference: boolean): ChatGptAccountError {
  if (inference && status >= 500) return new ChatGptDeliveryUncertainError("CHATGPT_OCR_FAILED");
  const provider = PublicError.safeParse(value), code = provider.success ? provider.data.error.code : undefined;
  if (status === 401 || status === 403) return new ChatGptAccountError("CHATGPT_AUTH_INVALID");
  if (status === 429) return new ChatGptAccountError(code === "insufficient_quota" ? "CHATGPT_USAGE_LIMIT" : "CHATGPT_RATE_LIMITED");
  return new ChatGptAccountError(code === "model_not_found" ? "CHATGPT_MODEL_UNAVAILABLE" : "CHATGPT_REQUEST_REJECTED");
}

function createApiRequest(key: string, request: typeof fetch) {
  return async (path: "/models" | "/responses", signal?: AbortSignal, body?: string): Promise<unknown> => {
    const inference = path === "/responses";
    if (signal?.aborted === true) throw new ChatGptAccountError("CHATGPT_OCR_CANCELLED");
    const deadline = AbortSignal.timeout(90_000);
    let response: Response;
    try {
      response = await request(`${API}${path}`, { redirect: "error", signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
        headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { method: "POST", body }) });
    } catch { throw inference ? new ChatGptDeliveryUncertainError("CHATGPT_OCR_FAILED") : new ChatGptAccountError("CHATGPT_MODELS_UNAVAILABLE"); }
    let value: unknown;
    try { value = await readJson(response); }
    catch {
      if (response.ok) throw inference ? new ChatGptDeliveryUncertainError("CHATGPT_OCR_INCOMPLETE") : new ChatGptAccountError("CHATGPT_MODELS_UNAVAILABLE");
    }
    if (!response.ok) throw providerRefusal(response.status, value, inference);
    if (JSON.stringify(value).includes(key)) throw new ChatGptAccountError(inference ? "CHATGPT_OCR_INVALID" : "CHATGPT_MODELS_UNAVAILABLE");
    return value;
  };
}

function inferenceRequest(input: AssistantInferenceRequest, key: string) {
  const parsed = AssistantInferenceRequestSchema.safeParse(input);
  if (!parsed.success) throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
  const media = assistantInputMedia(parsed.data.input);
  const body = JSON.stringify({ ...parsed.data, store: false, parallel_tool_calls: false, include: ["reasoning.encrypted_content"] });
  const bytes = Buffer.byteLength(body);
  const canonical = parsed.data.input.every(item => assistantUserParts(item).every(part => {
    if (part.type === "input_text") return true;
    const url = part.type === "input_image" ? part.image_url : part.file_data, payload = url.slice(url.indexOf(",") + 1);
    return Buffer.from(payload, "base64").toString("base64") === payload;
  }));
  if (bytes - media.base64Chars > 160_000 || bytes > ASSISTANT_REQUEST_MAX_BYTES || media.bytes > ASSISTANT_CONTEXT_MEDIA_MAX_BYTES || !canonical || body.includes(key)) {
    throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
  }
  return { body, request: parsed.data };
}

function publicOcrRequest(input: ChatGptOcrRequest, key: string) {
  const parsed = ChatGptOcrRequestSchema.safeParse(input);
  if (!parsed.success) throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
  const document = parsed.data.input;
  if (Buffer.from(document.base64, "base64").toString("base64") !== document.base64)
    throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
  const media = document.kind === "pdf"
    ? { type: "input_file", filename: document.filename, file_data: `data:application/pdf;base64,${document.base64}`, detail: "high" }
    : { type: "input_image", image_url: `data:${document.mediaType};base64,${document.base64}`, detail: "high" };
  const body = JSON.stringify({ model: parsed.data.model, store: false,
    input: [{ role: "user", content: [{ type: "input_text", text: parsed.data.instruction }, media] }] });
  if (body.includes(key)) throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
  return { body, model: parsed.data.model };
}

function completedOcr(value: unknown, model: string, key: string) {
  const response = completedResponse(value, model);
  const output = PublicOcrOutput.safeParse(response.output);
  if (!output.success) throw new ChatGptAccountError("CHATGPT_OCR_INCOMPLETE");
  const messages = output.data.filter(item => item.type === "message");
  const text = messages[0]?.content[0].text;
  if (messages.length !== 1 || text === undefined) throw new ChatGptAccountError("CHATGPT_OCR_INCOMPLETE");
  let extraction: unknown;
  try { extraction = JSON.parse(text); }
  catch { throw new ChatGptAccountError("CHATGPT_OCR_INVALID"); }
  if (JSON.stringify(extraction).includes(key)) throw new ChatGptAccountError("CHATGPT_OCR_INVALID");
  return { text, model, responseId: response.id };
}

function createApiKeyOcrStatus(publicModelSlugs: (signal?: AbortSignal) => Promise<string[]>, clock: Clock):
  Pick<OcrAccount, "checkStatus" | "checkedModelAvailable"> {
  let checked: { state: "unchecked" } | { state: "completed"; connection: ChatGptAccountStatus["connection"]; models: readonly string[] } = { state: "unchecked" };
  return {
    async checkStatus(signal, statusOptions) {
      const models = await publicModelSlugs(signal).catch((error: unknown) => { checked = { state: "unchecked" }; throw error; });
      const status: ChatGptAccountStatus = { account: { state: "signed-out" }, usage: { state: "available", resetAt: null },
        connection: Object.freeze({ state: "completed", checkedAt: IsoInstantSchema.parse(clock.now().toISOString()), failureCode: null }) };
      checked = { state: "completed", connection: status.connection, models };
      return statusOptions?.ocrModel === undefined ? status : { ...status, ocrModelAvailable: models.includes(statusOptions.ocrModel) };
    },
    checkedModelAvailable(model) {
      return checked.state === "completed" && chatGptConnectionCurrent(checked.connection, clock.nowMs()) && checked.models.includes(model);
    },
  };
}

function createApiKeyOcrOperation(send: ReturnType<typeof createApiRequest>, key: string,
  { retainOcrClosure, ocrClosure = {} }: ApiKeyAccountOptions): OcrAccount["withOcrOperation"] {
  return async function withOcrOperation<T>(readPage: (operation: OcrOperation) => Promise<T>, signal?: AbortSignal, check?: () => void) {
    let live = true, used = false;
    const assertCurrent = () => {
      if (ocrClosure.failure !== undefined) throw ocrClosure.failure;
      if (!live || signal?.aborted === true) throw new ChatGptAccountError("CHATGPT_OCR_CANCELLED");
      check?.();
    };
    assertCurrent();
    try {
      const result = await readPage(Object.freeze({
        assertCurrent,
        async extractText(input: ChatGptOcrRequest, requestSignal?: AbortSignal) {
          assertCurrent();
          if (used) throw new ChatGptAccountError("CHATGPT_OCR_CANCELLED");
          used = true;
          const request = publicOcrRequest(input, key);
          const combined = signal === undefined || requestSignal === undefined ? requestSignal ?? signal : AbortSignal.any([signal, requestSignal]);
          const value = await send("/responses", combined, request.body);
          assertCurrent();
          if (combined?.aborted === true) throw new ChatGptAccountError("CHATGPT_OCR_CANCELLED");
          return completedOcr(value, request.model, key);
        },
      }));
      assertCurrent();
      return result;
    } catch (error) {
      if (error instanceof ChatGptResourceClosureUnprovedError && ocrClosure.failure === undefined) {
        ocrClosure.failure = error;
        retainOcrClosure?.(error);
      }
      throw error;
    } finally { live = false; }
  };
}

function createKeyAccount(key: string, options: ApiKeyAccountOptions): KeyAccount {
  const send = createApiRequest(key, options.fetch ?? fetch);
  const authority: ChatGptAccountAuthority = Object.freeze({ revision: null, attemptGeneration: 0, availability: "available" });
  let catalog: AssistantModelCatalog | undefined;

  async function publicModelSlugs(signal?: AbortSignal): Promise<string[]> {
    const body = PublicModelList.safeParse(await send("/models", signal));
    if (!body.success) throw new ChatGptAccountError("CHATGPT_MODELS_UNAVAILABLE");
    if (signal?.aborted === true) throw new ChatGptAccountError("CHATGPT_CONNECTION_CANCELLED");
    return body.data.data.map(model => model.id);
  }

  return Object.freeze<KeyAccount>({
    readAuthority: async () => authority,
    revalidateAuthority: (captured: ChatGptAccountAuthority) => captured === authority,
    async listAssistantModels(signal?: AbortSignal) {
      const slugs = [...new Set((await publicModelSlugs(signal)).filter(slug => AssistantModelSlugSchema.safeParse(slug).success))];
      const projected = AssistantModelCatalogSchema.safeParse({ models: slugs.map(slug => ({ slug, displayName: assistantModelLabel(slug) })) });
      if (!projected.success) throw new ChatGptAccountError("CHATGPT_MODELS_UNAVAILABLE");
      catalog = projected.data;
      return { catalog, authority };
    },
    readAssistantModels() {
      if (catalog === undefined) throw new ChatGptAccountError("CHATGPT_MODELS_UNAVAILABLE");
      return catalog;
    },
    async inferAssistant(input: AssistantInferenceRequest, signal?: AbortSignal, assertCurrent?: () => void) {
      const { body, request } = inferenceRequest(input, key);
      assertCurrent?.();
      const value = await send("/responses", signal, body);
      assertCurrent?.();
      return completedInference(value, request, key);
    },
    ...createApiKeyOcrStatus(publicModelSlugs, options.clock ?? systemClock),
    withOcrOperation: createApiKeyOcrOperation(send, key, options),
  });
}

export function createAssistantApiKeyAccount(options: ApiKeyAccountOptions = {}): KeyAccount | undefined {
  const credential = readApiKey(keyFilePath(options));
  return credential.state === "available" ? createKeyAccount(credential.key, options) : undefined;
}

function createKeyFile(options: ApiKeyAccountOptions) {
  const path = keyFilePath(options);
  let closure: ChatGptResourceClosureUnprovedError | undefined;
  const assertClosed = () => { if (closure !== undefined) throw closure; };
  const retainClosure = (error: unknown) => {
    closure = new ChatGptResourceClosureUnprovedError(error);
    options.retainOcrClosure?.(closure);
  };
  const read = (): ApiKeyState => {
    if (closure !== undefined) return { state: "unavailable" };
    try { return readApiKey(path); }
    catch (error) {
      if (!hasUnprovedSourceClosure(error)) throw error;
      retainClosure(error);
      return { state: "unavailable" };
    }
  };
  return {
    assertClosed,
    read,
    write: (key: string | undefined) => {
      assertClosed();
      try { writeApiKey(path, key); }
      catch (cause) {
        if (hasUnprovedSourceClosure(cause)) retainClosure(cause);
        const kept = key === undefined && read().state !== "missing";
        assertClosed();
        throw new ChatGptAccountError(kept ? "CHATGPT_KEY_NOT_REMOVED" : "CHATGPT_KEY_UNSAVED", undefined, { cause });
      }
    },
  };
}

async function assertKeyWorks(account: KeyAccount, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(KEY_CHECK_DEADLINE_MS);
  try { await account.checkStatus(signal === undefined ? deadline : AbortSignal.any([signal, deadline])); }
  catch (cause) {
    const refused = cause instanceof ChatGptAccountError && cause.code === "CHATGPT_AUTH_INVALID";
    throw new ChatGptAccountError(refused ? "CHATGPT_KEY_REFUSED" : "CHATGPT_KEY_UNCHECKED", undefined, { cause });
  }
}

function createKeySource(options: ApiKeyAccountOptions) {
  const file = createKeyFile(options), accountOptions = { ...options, ocrClosure: {} };
  let held: { key: string; account: KeyAccount } | undefined;
  return {
    read: file.read,
    assertClosed: file.assertClosed,
    account() {
      const saved = file.read();
      file.assertClosed();
      if (saved.state !== "available") return undefined;
      if (held?.key !== saved.key) held = { key: saved.key, account: createKeyAccount(saved.key, accountOptions) };
      return held.account;
    },
    async save(key: string, assertCurrent: () => void, signal?: AbortSignal) {
      if (!isApiKey(key)) throw new ChatGptAccountError("CHATGPT_KEY_REFUSED");
      const before = file.read(), account = createKeyAccount(key, accountOptions);
      file.assertClosed();
      if (before.state === "unavailable") throw new ChatGptAccountError("CHATGPT_KEY_FILE_REFUSED");
      await assertKeyWorks(account, signal);
      assertCurrent();
      if (!isDeepStrictEqual(file.read(), before)) throw new ChatGptAccountError("CHATGPT_KEY_UNSAVED");
      file.write(key);
      held = { key, account };
    },
    remove() {
      file.write(undefined);
      held = undefined;
    },
  };
}

function createAccessChoice(keys: ReturnType<typeof createKeySource>, assertCurrent: () => void) {
  let mode: AssistantAccessView["mode"] = keys.read().state !== "available" ? "subscription" : "api-key";
  let generation = 0;
  keys.assertClosed();
  const read = (): AssistantAccessView => {
    assertCurrent();
    const { state } = keys.read();
    return { mode: state === "missing" ? "subscription" : mode, apiKeyAvailable: state === "available",
      ...(state === "unavailable" && { apiKeyProblem: "CHATGPT_KEY_FILE_REFUSED" as const }) };
  };
  return {
    read,
    generation: () => generation,
    set: ({ mode: choice, expectedMode }: z.infer<typeof AssistantAccessChangeSchema>) => {
      const current = read();
      if (current.mode !== expectedMode || choice === "api-key" && !current.apiKeyAvailable) return undefined;
      if (choice !== current.mode) generation++;
      mode = choice;
      return read();
    },
    changeKey: async (change: AssistantKeyChange, signal?: AbortSignal) => {
      assertCurrent();
      if (change.action === "save") await keys.save(change.key, assertCurrent, signal);
      else keys.remove();
      mode = change.action === "remove" ? "subscription" : "api-key";
      return read();
    },
  };
}

export function createCopyAssistantAccess(profile: RuntimeProfile, assertCurrent: () => void,
  subscription: SubscriptionAccount, options: ApiKeyAccountOptions = {}) {
  if (profile !== "development" && profile !== "staging") return undefined;
  assertCurrent();
  const keys = createKeySource(options);
  const { read, set, changeKey, generation } = createAccessChoice(keys, assertCurrent);
  const capture = (): AccessSelection => {
    const usesKey = read().mode === "api-key", selectedGeneration = generation();
    const keyAccount = usesKey ? keys.account() : undefined;
    if (usesKey && keyAccount === undefined) throw new ChatGptAccountError("CHATGPT_AUTH_UNAVAILABLE");
    const current = () => selectedGeneration === generation();
    return { account: keyAccount ?? subscription, keyAccount, current, assertCurrent: () => {
      assertCurrent();
      if (!current()) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
      return true;
    } };
  };
  const account = routeAssistantAccount(capture, assertCurrent);
  return {
    account, read, set, changeKey,
    ocrAccount: (subscriptionOcr: OcrAccount) => routeOcrAccount(() => {
      const selection = capture();
      return { account: selection.keyAccount ?? subscriptionOcr, assertCurrent: () => selection.assertCurrent() };
    }),
    models: (signal?: AbortSignal) => read().mode === "subscription" ? account.readAssistantModels() : account.listAssistantModels(signal).then(({ catalog }) => catalog),
    prepareAssistantModelPreference: (choice: AssistantModelPreference, check: () => true) => prepareModelPreference(subscription, capture(), choice, check),
  };
}
