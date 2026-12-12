import type { AccountContext } from "./chatgpt-context.js";
import { type InferenceOperation, beginInference, consumeInferenceResponse, rejectPlanResponse, rejectProviderCode, persistPlanUsage } from "./chatgpt-inference.js";
import { type ChatGptOcrRequest, fault, ChatGptOcrRequestSchema, ChatGptResourceClosureUnprovedError, RESOURCE, ChatGptAccountError, ChatGptDeliveryUncertainError } from "./chatgpt-lifecycle.js";
import { active, request, recordProviderCode } from "./chatgpt-transport.js";
import { z } from "zod";
import type { AssistantInferenceRequest } from "../../models/dashboard/assistant.js";
import type { ChatGptInferenceDiagnostic } from "../../models/events/timeline.js";
import { inferenceContentType, ChatGptResponsesDecoder } from "./chatgpt-responses-decoder.js";
import { recordFailure } from "./chatgpt-authority.js";
import { ChatGptCredentialError } from "../storage/configuration/chatgpt-credential-repository.js";

async function extractBoundText(ctx: AccountContext, operation: InferenceOperation, input: ChatGptOcrRequest, signal?: AbortSignal): Promise<{ readonly text: string; readonly model: string; readonly responseId: string }> {
  const cancelled = () => signal?.aborted === true;
  operation.assertCurrent(); if (cancelled()) throw fault("CHATGPT_OCR_CANCELLED");
  const parsed = ChatGptOcrRequestSchema.safeParse(input); if (!parsed.success) throw fault("CHATGPT_OCR_INVALID");
  const document = parsed.data.input;
  if (Buffer.from(document.base64, "base64").toString("base64") !== document.base64) throw fault("CHATGPT_OCR_INVALID");
  const content = document.kind === "image" ? { type: "input_image", image_url: `data:${document.mediaType};base64,${document.base64}`, detail: "high" }
    : { type: "input_file", filename: document.filename, file_data: `data:application/pdf;base64,${document.base64}` };
  return responseText(ctx, { model: parsed.data.model, input: [{ role: "user", content: [{ type: "input_text", text: parsed.data.instruction }, content] }], accept: result => result, signal, streamLimit: 4_000_000, operation });
}

export async function withOcrOperation<T>(ctx: AccountContext, readPage: (operation: Readonly<{
  assertCurrent(this: void): void;
  extractText(input: ChatGptOcrRequest, signal?: AbortSignal): Promise<{ readonly text: string; readonly model: string; readonly responseId: string }>;
}>) => Promise<T>, signal?: AbortSignal, assertCurrent?: () => void): Promise<T> {
  const operation = await beginInference(ctx, signal, assertCurrent);
  let used = false;
  try {
    operation.assertCurrent();
    const result = await readPage(Object.freeze({ assertCurrent: operation.assertCurrent,
      extractText: (input: ChatGptOcrRequest, requestSignal?: AbortSignal) => {
        operation.assertCurrent();
        if (used) throw fault("CHATGPT_OCR_CANCELLED");
        used = true;
        return extractBoundText(ctx, operation, input, requestSignal ?? signal);
      } }));
    operation.assertCurrent();
    return result;
  } catch (error) {
    if (error instanceof ChatGptResourceClosureUnprovedError) ctx.retainResourceClosure(error, operation);
    throw error;
  } finally { operation.close(); }
}

export async function extractText(ctx: AccountContext, input: ChatGptOcrRequest, signal?: AbortSignal) {
  active(ctx);
  if (signal?.aborted === true) throw fault("CHATGPT_OCR_CANCELLED");
  if (!ChatGptOcrRequestSchema.safeParse(input).success || Buffer.from(input.input.base64, "base64").toString("base64") !== input.input.base64) throw fault("CHATGPT_OCR_INVALID");
  return withOcrOperation(ctx, operation => operation.extractText(input, signal), signal);
}

async function responseText<T>(ctx: AccountContext, { model, input, accept, signal, streamLimit = 4_000_000, operation }: {
  model: string;
  input: readonly unknown[];
  accept: (result: { readonly text: string; readonly model: string; readonly responseId: string }) => T;
  signal?: AbortSignal;
  streamLimit?: number;
  operation?: InferenceOperation;
}): Promise<T> {
  return responseStream(ctx, { model, input, accept: (terminal, output, textOutputIndex, argumentDeltas) => {
    const parsed = z.object({ output: z.array(z.discriminatedUnion("type", [
      z.object({ type: z.literal("reasoning"), id: z.string().min(1), status: z.literal("completed").optional(),
        summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string() })) }),
      z.object({ type: z.literal("message"), role: z.literal("assistant"), status: z.literal("completed"),
        content: z.tuple([z.object({ type: z.literal("output_text"), text: z.string().min(1) })]) }),
    ])).min(1).max(32) }).parse(terminal);
    const messages = parsed.output.filter(item => item.type === "message");
    if (messages.length !== 1 || argumentDeltas.size !== 0) throw fault("CHATGPT_OCR_INCOMPLETE");
    const message = messages[0], text = message.content[0].text;
    if (output !== "" && output !== text || textOutputIndex !== undefined && parsed.output.indexOf(message) !== textOutputIndex) throw fault("CHATGPT_OCR_INCOMPLETE");
    return accept({ text, model: terminal.model, responseId: terminal.id });
  }, signal, streamLimit, assistant: undefined, capturedOperation: operation });
}

export async function responseStream<T>(ctx: AccountContext, { model, input, accept, signal, streamLimit, assistant, capturedOperation }: {
  model: string;
  input: readonly unknown[];
  accept: (terminal: { id: string; model: string; output: unknown[]; usage?: unknown }, text: string, textOutputIndex: number | undefined, argumentDeltas: ReadonlyMap<number, string>) => T;
  signal: AbortSignal | undefined;
  streamLimit: number;
  assistant?: Readonly<{ reasoning: AssistantInferenceRequest["reasoning"]; tools: AssistantInferenceRequest["tools"]; parallel_tool_calls: false; include: readonly ["reasoning.encrypted_content"] }>;
  capturedOperation?: InferenceOperation;
}): Promise<T> {
  const cancelled = () => signal?.aborted === true;
  active(ctx); if (cancelled()) throw fault("CHATGPT_OCR_CANCELLED");
  const operation = capturedOperation ?? await beginInference(ctx, signal, undefined, assistant === undefined ? "ocr" : "assistant");
  const diagnostic: ChatGptInferenceDiagnostic = { operation: assistant === undefined ? "ocr" : "assistant", path: "transport", contentType: "missing", providerCode: "none" };
  let posted = false, definite = false;
  try {
    operation.assertCurrent();
    const { credentials } = operation, session = credentials.session;
    if (session === null) throw fault("CHATGPT_PLAN_DISABLED");
    posted = true;
    const response = await request(ctx, { url: `${RESOURCE}/responses`, init: { method: "POST", headers: { Authorization: `Bearer ${session.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, store: false, stream: true, input, ...assistant }) }, signal, diagnostic });
    diagnostic.contentType = inferenceContentType(response.headers.get("content-type"));
    diagnostic.hasBody = response.body !== null;
    return await consumeInferenceResponse(ctx, response, async () => {
      operation.assertCurrent();
      if (!response.ok) { definite = true; await rejectPlanResponse(ctx, { response, operation, diagnostic }); }
      diagnostic.path = "content-type";
      if (response.body === null || diagnostic.contentType !== "text/event-stream" && diagnostic.contentType !== "missing") { await response.body?.cancel(); throw fault("CHATGPT_OCR_FAILED"); }
      return decodeStream(ctx, response.body, { response, operation, model, streamLimit, diagnostic, accept, cancelled, markDefinite: () => { definite = true; } });
    });
  } catch (error) {
    if (error instanceof ChatGptResourceClosureUnprovedError) diagnostic.path = "resource-closure";
    const failure = posted && !definite && error instanceof ChatGptAccountError && !(error instanceof ChatGptResourceClosureUnprovedError) ? new ChatGptDeliveryUncertainError(error.code) : error;
    recordFailure(ctx, failure, diagnostic, { method: "POST", route: "/v1/responses" });
    throw failure;
  } finally { if (capturedOperation === undefined) operation.close(); }
}

async function decodeStream<T>(ctx: AccountContext, body: ReadableStream<Uint8Array>, { response, operation, model, streamLimit, diagnostic, accept, cancelled, markDefinite }: { response: Response; operation: InferenceOperation; model: string; streamLimit: number; diagnostic: ChatGptInferenceDiagnostic; accept: (terminal: { id: string; model: string; output: unknown[]; usage?: unknown }, text: string, textOutputIndex: number | undefined, argumentDeltas: ReadonlyMap<number, string>) => T; cancelled: () => boolean; markDefinite: () => void }): Promise<T> {
  const reader = body.getReader();
  const decoder = new ChatGptResponsesDecoder({ model, streamLimit, diagnostic, fault, accept });
  let outcome: { readonly kind: "value"; readonly value: T } | { readonly kind: "error"; readonly error: unknown };
  try {
    for (;;) {
      diagnostic.path = "stream-read";
      const chunk = await reader.read(); if (chunk.done) break;
      operation.assertCurrent();
      if (cancelled()) throw fault("CHATGPT_OCR_CANCELLED");
      const failure = decoder.push(chunk.value);
      if (failure !== undefined) {
        recordProviderCode(diagnostic, failure.code);
        await rejectProviderCode(ctx, failure.code, operation, failure.resetAtSeconds);
        throw fault(failure.fallback);
      }
    }
    const result = decoder.finish();
    if (operation.epoch !== ctx.lifecycle.epoch) throw fault("CHATGPT_OCR_INCOMPLETE");
    operation.assertCurrent();
    diagnostic.path = "usage-persistence";
    await persistPlanUsage(ctx, operation, "available");
    operation.assertCurrent();
    if (cancelled()) throw fault("CHATGPT_OCR_CANCELLED");
    outcome = { kind: "value", value: result };
  } catch (error) { outcome = { kind: "error", error: streamFailure(error, cancelled) }; }
  if (decoder.definite) markDefinite();
  const provedCancellation = (cause: unknown): boolean => outcome.kind === "error"
    && outcome.error instanceof ChatGptAccountError && outcome.error.code === "CHATGPT_OCR_CANCELLED"
    && cause instanceof ChatGptAccountError && cause.code === "CHATGPT_OCR_CANCELLED";
  const failedClosure = (cause: unknown): void => {
    const error = new ChatGptResourceClosureUnprovedError(outcome.kind === "value" ? cause
      : new AggregateError([outcome.error, cause], "ChatGPT response and closure failed"));
    ctx.retainResourceClosure(error, reader, response, operation); outcome = { kind: "error", error };
  };
  let readerReleased = false;
  try { await reader.cancel(); readerReleased = true; }
  catch (cause) { if (provedCancellation(cause)) readerReleased = true; else failedClosure(cause); }
  try { reader.releaseLock(); readerReleased = true; }
  catch (cause) { if (!readerReleased) failedClosure(cause); }
  if (outcome.kind === "error") throw outcome.error;
  operation.assertCurrent();
  return outcome.value;
}

function streamFailure(error: unknown, cancelled: () => boolean): Error {
  return error instanceof ChatGptAccountError || error instanceof ChatGptCredentialError
    ? error : fault(cancelled() ? "CHATGPT_OCR_CANCELLED" : "CHATGPT_OCR_INCOMPLETE");
}
