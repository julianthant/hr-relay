import type { AccountContext } from "./chatgpt-context.js";
import { type AssistantInferenceRequest, AssistantInferenceRequestSchema, assistantInputMedia, ASSISTANT_REQUEST_MAX_BYTES, ASSISTANT_CONTEXT_MEDIA_MAX_BYTES, AssistantInferenceResultSchema, assistantUserParts } from "../../models/dashboard/assistant.js";
import { type InferenceOperation, beginInference, inferenceAuthority, inferenceAuthorityCurrent } from "./chatgpt-inference.js";
import { active } from "./chatgpt-transport.js";
import { fault, ChatGptResourceClosureUnprovedError, type ChatGptAccountAuthority } from "./chatgpt-lifecycle.js";
import { responseStream } from "./chatgpt-stream.js";
import { z } from "zod";
import { AssistantCallUsageSchema } from "../../models/dashboard/assistant-usage.js";
import { type AssistantModelPreference, AssistantModelPreferenceSchema } from "../../models/config/assistant-model-preference.js";
import { readModelCatalog } from "./chatgpt-status.js";

async function inferBoundAssistant(ctx: AccountContext, input: AssistantInferenceRequest, signal?: AbortSignal, operation?: InferenceOperation) {
  active(ctx);
  const parsed = AssistantInferenceRequestSchema.safeParse(input);
  if (!parsed.success) throw fault("CHATGPT_OCR_INVALID");
  const media = assistantInputMedia(parsed.data.input), bytes = Buffer.byteLength(JSON.stringify(parsed.data));
  if (bytes - media.base64Chars > 160_000 || bytes > ASSISTANT_REQUEST_MAX_BYTES || media.bytes > ASSISTANT_CONTEXT_MEDIA_MAX_BYTES
    || !parsed.data.input.every(canonicalMedia)) throw fault("CHATGPT_OCR_INVALID");
  return responseStream(ctx, { model: parsed.data.model, input: parsed.data.input, accept: (terminal, text, textOutputIndex, argumentDeltas) => {
    const providerUsage = z.object({ input_tokens: z.unknown(), output_tokens: z.unknown(), total_tokens: z.unknown() }).safeParse(terminal.usage);
    const measured = providerUsage.success ? AssistantCallUsageSchema.safeParse({ state: "measured", inputTokens: providerUsage.data.input_tokens,
      outputTokens: providerUsage.data.output_tokens, totalTokens: providerUsage.data.total_tokens }) : undefined;
    const usage = measured?.success ? measured.data : { state: "unavailable", reason: terminal.usage === undefined || terminal.usage === null ? "missing" : "invalid" };
    const result = AssistantInferenceResultSchema.parse({ responseId: terminal.id, model: terminal.model, output: terminal.output, usage });
    if (result.model !== parsed.data.model) throw fault("CHATGPT_OCR_INCOMPLETE");
    const calls = result.output.filter(item => item.type === "function_call");
    verifyMessage(result, calls.length, text, textOutputIndex);
    verifyCalls(parsed.data, result, argumentDeltas);
    return result;
  }, signal, streamLimit: 160_000, assistant: { reasoning: parsed.data.reasoning, tools: parsed.data.tools, parallel_tool_calls: false, include: ["reasoning.encrypted_content"] }, capturedOperation: operation });
}

export async function inferAssistant(ctx: AccountContext, input: AssistantInferenceRequest, signal?: AbortSignal, assertCurrent: (recordedQuota?: boolean) => void = () => {}) {
  const operation = await beginInference(ctx, signal, recordedQuota => { ctx.options.admission.assertProfileRuntime(); assertCurrent(recordedQuota); }, "assistant");
  try { return await inferBoundAssistant(ctx, input, signal, operation); }
  finally { operation.close(); }
}

function assertAssistantCurrent(check: () => true): void {
  const current: unknown = check();
  if (current instanceof Promise) void current.catch(() => {});
  if (current !== true) throw fault('CHATGPT_ASSISTANT_REFUSED');
}

export async function prepareAssistantModelPreference(ctx: AccountContext, input: AssistantModelPreference, check: () => true, signal?: AbortSignal): Promise<() => true> {
  active(ctx);
  const choice = Object.freeze(AssistantModelPreferenceSchema.parse(input));
  const assertSelectionCurrent = (): true => {
    assertAssistantCurrent(check);
    if (signal?.aborted === true) throw fault("CHATGPT_OCR_CANCELLED");
    return true;
  };
  assertSelectionCurrent();
  if (ctx.closureFailures.size !== 0) throw new ChatGptResourceClosureUnprovedError(new AggregateError([...ctx.closureFailures.keys()], 'chatgpt-assistant-resource-closure-unproved'));
  const operation = await beginInference(ctx, signal, assertSelectionCurrent, "assistant");
  let authority: ChatGptAccountAuthority;
  try {
    const { catalog } = await readModelCatalog(ctx, operation, signal);
    operation.assertCurrent();
    if (!catalog.models.some(model => model.slug === choice.slug)) throw fault('CHATGPT_ASSISTANT_REFUSED');
    authority = await inferenceAuthority(ctx, operation.credentials, operation.epoch);
    operation.assertCurrent();
  } finally { operation.close(); }
  const assertPreparedCurrent = (): true => {
    active(ctx); assertSelectionCurrent();
    if (ctx.closureFailures.size !== 0) throw new ChatGptResourceClosureUnprovedError(new AggregateError([...ctx.closureFailures.keys()], 'chatgpt-assistant-resource-closure-unproved'));
    if (!inferenceAuthorityCurrent(ctx, authority)) throw fault("CHATGPT_OCR_CANCELLED");
    return true;
  };
  assertPreparedCurrent();
  return assertPreparedCurrent;
}

function canonicalMedia(item: AssistantInferenceRequest["input"][number]): boolean {
  return assistantUserParts(item).every(part => {
    if (part.type === "input_text") return true;
    const url = part.type === "input_image" ? part.image_url : part.file_data, payload = url.slice(url.indexOf(",") + 1);
    return Buffer.from(payload, "base64").toString("base64") === payload;
  });
}

function verifyMessage(result: z.infer<typeof AssistantInferenceResultSchema>, callCount: number, text: string, textOutputIndex: number | undefined): void {
  const messages = result.output.filter(item => item.type === "message");
  if (callCount > 1 || messages.length > 1 || callCount === 1 && messages.length !== 0 || callCount === 0 && messages.length !== 1) throw fault("CHATGPT_OCR_INCOMPLETE");
  const message = messages[0], content = message?.content.map(part => part.text).join("") ?? "";
  if (text !== "" && text !== content || textOutputIndex !== undefined && (message === undefined || result.output.indexOf(message) !== textOutputIndex)) throw fault("CHATGPT_OCR_INCOMPLETE");
}

function verifyCalls(input: AssistantInferenceRequest, result: z.infer<typeof AssistantInferenceResultSchema>, argumentDeltas: ReadonlyMap<number, string>): void {
  const calls = result.output.filter(item => item.type === "function_call");
  for (const call of calls) {
    const namespace = input.tools.find(tool => tool.name === call.namespace);
    if (namespace?.tools.filter(tool => tool.name === call.name).length !== 1) throw fault("CHATGPT_OCR_INCOMPLETE");
    const argumentsValue: unknown = JSON.parse(call.arguments);
    if (argumentsValue === null || typeof argumentsValue !== "object" || Array.isArray(argumentsValue)) throw fault("CHATGPT_OCR_INCOMPLETE");
  }
  for (const [index, delta] of argumentDeltas) {
    const item = result.output[index];
    if (item?.type !== "function_call" || item.arguments !== delta) throw fault("CHATGPT_OCR_INCOMPLETE");
  }
}
