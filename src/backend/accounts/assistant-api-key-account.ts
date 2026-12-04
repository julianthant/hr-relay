import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { AssistantModelSlugSchema, assistantModelLabel, type AssistantModelPreference } from "../../models/config/assistant-model-preference.js";
import type { RuntimeProfile } from "../../models/config/define-runtime-isolation.js";
import { ASSISTANT_CONTEXT_MEDIA_MAX_BYTES, ASSISTANT_REQUEST_MAX_BYTES, AssistantInferenceRequestSchema,
  AssistantInferenceResultSchema, AssistantModelCatalogSchema, assistantInputMedia, assistantUserParts,
  type AssistantInferenceRequest, type AssistantModelCatalog } from "../../models/dashboard/assistant.js";
import { AssistantCallUsageSchema } from "../../models/dashboard/assistant-usage.js";
import { AssistantAccessModeSchema, type AssistantAccessChangeSchema, type AssistantAccessView } from "../../models/dashboard/assistant/shared.js";
import { noSymlinkAncestry, readPrivateFile } from "../storage/configuration/credential-safe-file.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../storage/private-path.js";
import { ChatGptAccountError, ChatGptDeliveryUncertainError, type ChatGptAccountAuthority,
  type ChatGptAccountService } from "./chatgpt-account-service.js";

const API = "https://api.openai.com/v1";
const PublicModelList = z.object({ data: z.array(z.object({ id: z.string() })) });
const PublicResponse = z.object({ id: z.string(), model: z.string(), status: z.enum(["completed", "failed", "incomplete"]),
  output: z.array(z.unknown()), usage: z.unknown().optional() });
const PublicUsage = z.object({ input_tokens: z.unknown(), output_tokens: z.unknown(), total_tokens: z.unknown() });
const PublicError = z.object({ error: z.object({ code: z.string().nullish() }) });

type AssistantAccount = Pick<ChatGptAccountService, "inferAssistant" | "listAssistantModels" | "readAssistantModels" | "readAuthority" | "revalidateAuthority">;
type ApiKeyAccountOptions = { keyFile?: string; fetch?: typeof fetch };
type SubscriptionAccount = AssistantAccount & Pick<ChatGptAccountService, "prepareAssistantModelPreference">;

function readKey(path: string): { state: "available"; key: string } | { state: "unavailable" } {
  try {
    if (!noSymlinkAncestry(dirname(path), new Map())) return { state: "unavailable" };
    const file = readPrivateFile(path, { label: "launcher", maxBytes: 8192 });
    if (file === undefined || (Number(file.stat.mode) & 0o7777) !== 0o600) return { state: "unavailable" };
    try {
      const key = parseEnv(file.bytes.toString("utf8"))["OPENAI_API_KEY"];
      return typeof key === "string" && /^[A-Za-z0-9_-]{16,4096}$/u.test(key) ? { state: "available", key } : { state: "unavailable" };
    } finally { file.bytes.fill(0); }
  } catch { return { state: "unavailable" }; }
}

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

function completedInference(body: unknown, request: AssistantInferenceRequest, key: string) {
  const parsed = PublicResponse.safeParse(body);
  if (!parsed.success) throw new ChatGptDeliveryUncertainError("CHATGPT_OCR_INCOMPLETE");
  const response = parsed.data;
  if (response.status !== "completed") throw new ChatGptAccountError(response.status === "failed" ? "CHATGPT_OCR_FAILED" : "CHATGPT_OCR_INCOMPLETE");
  const isSnapshot = response.model.startsWith(`${request.model}-`) && /^\d{4}-\d{2}-\d{2}$/u.test(response.model.slice(request.model.length + 1));
  if (response.model !== request.model && !isSnapshot) throw new ChatGptAccountError("CHATGPT_OCR_INCOMPLETE");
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
      // The HTTP status still classifies a provider refusal with no usable body.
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

export function createAssistantApiKeyAccount(options: ApiKeyAccountOptions = {}): AssistantAccount | undefined {
  const credential = readKey(options.keyFile ?? join(homedir(), ".config", "relay", "openai-api-key.env"));
  if (credential.state === "unavailable") return undefined;
  const { key } = credential, send = createApiRequest(key, options.fetch ?? fetch);
  const authority: ChatGptAccountAuthority = Object.freeze({ revision: null, attemptGeneration: 0, availability: "available" });
  let catalog: AssistantModelCatalog | undefined;

  return Object.freeze({
    readAuthority: async () => authority,
    revalidateAuthority: (captured: ChatGptAccountAuthority) => captured === authority,
    async listAssistantModels(signal?: AbortSignal) {
      const body = PublicModelList.safeParse(await send("/models", signal));
      if (!body.success) throw new ChatGptAccountError("CHATGPT_MODELS_UNAVAILABLE");
      const slugs = [...new Set(body.data.data.map(model => model.id).filter(slug => AssistantModelSlugSchema.safeParse(slug).success))];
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
  });
}

function saveMode(path: string, choice: AssistantAccessView["mode"]): void {
  const directory = dirname(path), stage = join(directory, `.${randomUUID()}.tmp`);
  try {
    writePrivateStage(stage, Buffer.from(`${JSON.stringify(choice)}\n`));
    replacePrivateFile(stage, path);
    fsyncPath(directory);
  } finally { rmSync(stage, { force: true }); }
}

type AccessSelection = { account: AssistantAccount; generation: number; assertCurrent(): true };

function routeAssistantAccount(capture: () => AccessSelection, assertCurrent: () => void) {
  const issued = new WeakMap<ChatGptAccountAuthority, { authority: ChatGptAccountAuthority; generation: number }>();
  function issue(authority: ChatGptAccountAuthority, selection: AccessSelection) {
    selection.assertCurrent();
    const view = Object.freeze({ ...authority });
    issued.set(view, { authority, generation: selection.generation });
    return view;
  }
  return Object.freeze<AssistantAccount>({
    async readAuthority(admission) {
      const selection = capture();
      return issue(await selection.account.readAuthority(admission), selection);
    },
    revalidateAuthority(view, admission) {
      assertCurrent();
      const saved = issued.get(view);
      if (saved === undefined) return false;
      const selection = capture();
      return saved.generation === selection.generation && selection.account.revalidateAuthority(saved.authority, admission);
    },
    async listAssistantModels(signal) {
      const selection = capture();
      const { catalog, authority } = await selection.account.listAssistantModels(signal);
      return { catalog, authority: issue(authority, selection) };
    },
    readAssistantModels: () => capture().account.readAssistantModels(),
    async inferAssistant(input, signal, check) {
      const selection = capture();
      return selection.account.inferAssistant(input, signal, recordedQuota => { check?.(recordedQuota); selection.assertCurrent(); });
    },
  });
}

async function prepareModelPreference(subscription: SubscriptionAccount, selection: AccessSelection, choice: AssistantModelPreference, check: () => true) {
  const assertSelection = () => { check(); return selection.assertCurrent(); };
  if (selection.account === subscription) return subscription.prepareAssistantModelPreference(choice, assertSelection);
  assertSelection();
  const { catalog, authority } = await selection.account.listAssistantModels();
  assertSelection();
  if (!catalog.models.some(model => model.slug === choice.slug)) throw new ChatGptAccountError("CHATGPT_ASSISTANT_REFUSED");
  return () => {
    assertSelection();
    if (!selection.account.revalidateAuthority(authority)) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
    return true as const;
  };
}

export function createCopyAssistantAccess(profile: RuntimeProfile, runtime: { stateRoot: string; assertCurrent: () => void },
  subscription: SubscriptionAccount, options?: ApiKeyAccountOptions) {
  if (profile !== "development" && profile !== "staging") return undefined;
  const { stateRoot, assertCurrent } = runtime;
  assertCurrent();
  const keyAccount = createAssistantApiKeyAccount(options);
  const path = join(stateRoot, "assistant-access.json");
  const readMode = () => {
    const file = readPrivateFile(path, { label: "launcher", maxBytes: 32 });
    return file === undefined ? "subscription" : AssistantAccessModeSchema.parse(JSON.parse(file.bytes.toString("utf8")));
  };
  let mode = readMode(), generation = 0;
  const read = (): AssistantAccessView => { assertCurrent(); return { mode, apiKeyAvailable: keyAccount !== undefined }; };
  const set = ({ mode: choice, expectedMode }: z.infer<typeof AssistantAccessChangeSchema>) => {
    assertCurrent();
    if (mode !== expectedMode || choice === "api-key" && keyAccount === undefined) return undefined;
    if (choice !== mode) {
      try { saveMode(path, choice); }
      finally {
        const saved = readMode();
        if (saved !== mode) { mode = saved; generation++; }
      }
    }
    return read();
  };
  const capture = (): AccessSelection => {
    assertCurrent();
    const selected = mode === "api-key" ? keyAccount : subscription, selectedGeneration = generation;
    if (selected === undefined) throw new ChatGptAccountError("CHATGPT_AUTH_UNAVAILABLE");
    return { account: selected, generation: selectedGeneration, assertCurrent: () => {
      assertCurrent();
      if (selectedGeneration !== generation) throw new ChatGptAccountError("CHATGPT_AUTH_INVALID");
      return true;
    } };
  };
  const account = routeAssistantAccount(capture, assertCurrent);
  return {
    account, read, set,
    models: (signal?: AbortSignal) => mode === "subscription" ? account.readAssistantModels() : account.listAssistantModels(signal).then(({ catalog }) => catalog),
    prepareAssistantModelPreference: (choice: AssistantModelPreference, check: () => true) => prepareModelPreference(subscription, capture(), choice, check),
  };
}
