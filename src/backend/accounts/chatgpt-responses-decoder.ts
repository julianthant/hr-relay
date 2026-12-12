import { z } from "zod";
import { ChatGptInferenceDiagnosticSchema, ChatGptStreamEventTypeSchema, ChatGptShapeKeySchema, type ChatGptInferenceDiagnostic } from "../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";

export const ResponsesModelSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
export const ProviderErrorSchema = z.object({ code: z.string().nullish(), resets_at: z.number().int().positive().max(253_402_300_799).nullish().catch(undefined) });
const indexSchema = z.number().int().min(0).max(31), idSchema = z.string().min(1).max(256);
const itemSchema = z.object({ id: idSchema, type: z.enum(["message", "reasoning", "function_call"]), status: z.literal("completed").optional() }).passthrough();
const addedItemSchema = itemSchema.omit({ status: true });
const eventSchema = z.object({ type: z.string(), delta: z.string().optional(), output_index: z.number().optional(), content_index: z.number().optional(),
  ...ProviderErrorSchema.shape, error: ProviderErrorSchema.nullish(),
  response: z.object({ error: ProviderErrorSchema.nullish() }).passthrough().optional() });
type ResponsesEvent = z.infer<typeof eventSchema>;

export function inferenceContentType(header: string | null): ChatGptInferenceDiagnostic["contentType"] {
  const contentType = header?.split(";")[0].trim().toLowerCase();
  const parsed = ChatGptInferenceDiagnosticSchema.shape.contentType.exclude(["missing", "other"]).safeParse(contentType);
  return contentType === undefined ? "missing" : parsed.success ? parsed.data : "other";
}
function inferenceShapeKey(key: PropertyKey): z.infer<typeof ChatGptShapeKeySchema> {
  if (typeof key === "number") return "[]";
  const parsed = ChatGptShapeKeySchema.safeParse(key);
  return parsed.success ? parsed.data : "*";
}

function isShapeValueType(type: string) {
  return type === "object" || type === "array" || type === "null" || type === "string" || type === "number" || type === "boolean";
}

function inferenceTerminalShape(value: unknown): NonNullable<ChatGptInferenceDiagnostic["terminalShape"]> {
  const shape: NonNullable<ChatGptInferenceDiagnostic["terminalShape"]> = { fields: [], truncated: false };
  const visit = (value: unknown, path: z.infer<typeof ChatGptShapeKeySchema>[]): void => {
    if (shape.fields.length === 128 || path.length > 8) { shape.truncated = true; return; }
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    if (!isShapeValueType(type)) return;
    shape.fields.push({ path, type });
    if (value === null || typeof value !== "object") return;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      visit((value as Record<string, unknown>)[key], [...path, Array.isArray(value) ? "[]" : inferenceShapeKey(key)]);
      if (shape.truncated) break;
    }
  };
  visit(value, []);
  return shape;
}

interface DecoderOptions<T> {
  readonly model: string;
  readonly streamLimit: number;
  readonly diagnostic: ChatGptInferenceDiagnostic;
  readonly fault: (code: "CHATGPT_OCR_FAILED" | "CHATGPT_OCR_INCOMPLETE" | "CHATGPT_ASSISTANT_REFUSED") => Error;
  readonly accept: (terminal: { id: string; model: string; output: unknown[]; usage?: unknown }, text: string,
    textOutputIndex: number | undefined, argumentDeltas: ReadonlyMap<number, string>) => T;
}

interface ProviderFailure {
  readonly code: string | undefined;
  readonly resetAtSeconds: number | undefined;
  readonly fallback: "CHATGPT_OCR_FAILED" | "CHATGPT_OCR_INCOMPLETE";
}

export class ChatGptResponsesDecoder<T> {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private buffer = "";
  private completed = false;
  private total = 0;
  private definitive = false;
  private textOutputIndex: number | undefined;
  private result: T | undefined;
  private responseIdentity: { id: string; model: string } | undefined;
  private readonly textDeltas = new Map<string, string>();
  private readonly argumentDeltas = new Map<number, string>();
  private readonly addedItems = new Map<number, z.infer<typeof addedItemSchema>>();
  private readonly doneItems = new Map<number, z.infer<typeof itemSchema>>();
  private readonly addedParts = new Map<string, string>();
  private readonly doneText = new Map<string, { item_id: string; output_index: number; content_index: number; text: string }>();
  private readonly doneArguments = new Map<number, { item_id: string; name?: string; arguments: string }>();
  private readonly doneParts = new Map<string, { output_index: number; content_index: number; part: unknown }>();

  constructor(private readonly options: DecoderOptions<T>) {}

  get definite(): boolean { return this.definitive; }

  push(chunk: Uint8Array): ProviderFailure | undefined {
    const { diagnostic, fault, streamLimit } = this.options;
    diagnostic.path = "stream-incomplete";
    this.total += chunk.length; if (this.total > streamLimit) throw fault("CHATGPT_OCR_INCOMPLETE");
    diagnostic.path = "stream-decode";
    this.buffer = (this.buffer + this.decoder.decode(chunk, { stream: true })).replace(/\r\n/gu, "\n");
    let end = this.buffer.indexOf("\n\n");
    while (end !== -1) {
      const frame = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 2);
      const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (data === "[DONE]" && !this.completed) {
        diagnostic.path = "stream-incomplete";
        throw fault("CHATGPT_OCR_INCOMPLETE");
      }
      if (data !== "" && data !== "[DONE]") {
        const failure = this.handleData(data);
        if (failure !== undefined) return failure;
      }
      end = this.buffer.indexOf("\n\n");
    }
  }

  finish(): T {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-decode";
    this.decoder.decode();
    diagnostic.path = "stream-incomplete";
    if (!this.completed || this.result === undefined || this.buffer.trim() !== "") throw fault("CHATGPT_OCR_INCOMPLETE");
    return this.result;
  }

  private handleData(data: string): ProviderFailure | undefined {
    const { diagnostic, fault } = this.options;
    const { event, value } = parseEvent(data, diagnostic);
    diagnostic.path = "stream-incomplete";
    if (this.completed) throw fault("CHATGPT_OCR_INCOMPLETE");
    if (event.type === "error" || event.type === "response.failed" || event.type === "response.incomplete") {
      this.definitive = true;
      return providerFailure(event, diagnostic);
    }
    if (event.type.includes("refusal")) {
      diagnostic.path = "stream-refusal";
      throw fault(diagnostic.operation === "assistant" ? "CHATGPT_ASSISTANT_REFUSED" : "CHATGPT_OCR_FAILED");
    }
    if (event.type === "response.created" || event.type === "response.in_progress") this.readIdentity(event.response);
    else if (event.type === "response.completed") this.complete(event.response);
    else this.handleOutputEvent(event, value);
  }

  private handleOutputEvent(event: ResponsesEvent, value: unknown): void {
    switch (event.type) {
      case "response.output_item.added":
      case "response.content_part.added": return this.addMember(event.type, value);
      case "response.output_text.delta": return this.writeTextDelta(value);
      case "response.function_call_arguments.delta": return this.writeArgumentDelta(event, value);
      case "response.output_text.done":
      case "response.content_part.done": return this.finishPart(event.type, value);
      case "response.function_call_arguments.done": return this.finishArguments(value);
      case "response.output_item.done": return this.finishItem(value);
    }
  }

  private assertMember(index: number, id: string, type?: string): void {
    const added = this.addedItems.get(index);
    if (added?.id !== id || type !== undefined && added.type !== type || this.doneItems.has(index)) throw this.options.fault("CHATGPT_OCR_INCOMPLETE");
  }

  private readIdentity(response: unknown): void {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-schema";
    const identity = z.object({ id: idSchema, model: ResponsesModelSchema }).parse(response);
    if (this.responseIdentity !== undefined && (identity.id !== this.responseIdentity.id || identity.model !== this.responseIdentity.model)) throw fault("CHATGPT_OCR_INCOMPLETE");
    this.responseIdentity = identity;
  }

  private addMember(type: string, value: unknown): void {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-done";
    if (type === "response.output_item.added") {
      const added = z.object({ output_index: indexSchema, item: addedItemSchema }).parse(value);
      if (added.output_index !== this.addedItems.size || [...this.addedItems.values()].some(item => item.id === added.item.id)) throw fault("CHATGPT_OCR_INCOMPLETE");
      this.addedItems.set(added.output_index, added.item);
      return;
    }
    const added = z.object({ output_index: indexSchema, item_id: idSchema, content_index: z.number().int().min(0).max(7), part: z.object({ type: z.string() }) }).parse(value);
    this.assertMember(added.output_index, added.item_id, "message");
    const key = `${added.output_index}:${added.content_index}`;
    if (this.addedParts.has(key) || added.content_index > 0 && !this.addedParts.has(`${added.output_index}:${added.content_index - 1}`)) throw fault("CHATGPT_OCR_INCOMPLETE");
    this.addedParts.set(key, added.part.type);
  }

  private writeTextDelta(value: unknown): void {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-delta";
    const delta = z.object({ output_index: indexSchema, item_id: idSchema, content_index: z.number().int().min(0).max(7), delta: z.string() }).parse(value);
    this.assertMember(delta.output_index, delta.item_id, "message");
    const key = `${delta.output_index}:${delta.content_index}`;
    if (this.addedParts.get(key) !== "output_text" || this.doneText.has(key) || this.doneParts.has(key)
      || this.textOutputIndex !== undefined && delta.output_index !== this.textOutputIndex) throw fault("CHATGPT_OCR_INCOMPLETE");
    this.textOutputIndex ??= delta.output_index;
    this.textDeltas.set(key, (this.textDeltas.get(key) ?? "") + delta.delta);
  }

  private writeArgumentDelta(event: ResponsesEvent, value: unknown): void {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-delta";
    const delta = z.object({ output_index: indexSchema, item_id: idSchema }).parse(value);
    this.assertMember(delta.output_index, delta.item_id, "function_call");
    if (this.doneArguments.has(delta.output_index)) throw fault("CHATGPT_OCR_INCOMPLETE");
    if (diagnostic.operation !== "assistant" || event.delta === undefined || event.output_index === undefined || !Number.isInteger(event.output_index) || event.output_index < 0 || event.output_index >= 32) throw fault("CHATGPT_OCR_INCOMPLETE");
    this.argumentDeltas.set(event.output_index, (this.argumentDeltas.get(event.output_index) ?? "") + event.delta);
  }

  private finishPart(type: string, value: unknown): void {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-done";
    const done = z.object({ output_index: indexSchema, item_id: idSchema, content_index: z.number().int().min(0).max(7) }).parse(value);
    this.assertMember(done.output_index, done.item_id, "message");
    const key = `${done.output_index}:${done.content_index}`;
    if (!this.addedParts.has(key)) throw fault("CHATGPT_OCR_INCOMPLETE");
    if (type === "response.output_text.done") {
      const text = z.object({ text: z.string().min(1) }).parse(value);
      if (this.doneText.has(key)) throw fault("CHATGPT_OCR_INCOMPLETE");
      this.doneText.set(key, { ...done, text: text.text });
    } else {
      const part = z.object({ part: z.unknown().refine(value => value !== undefined) }).parse(value);
      if (this.doneParts.has(key)) throw fault("CHATGPT_OCR_INCOMPLETE");
      this.doneParts.set(key, { ...done, part: part.part });
    }
  }

  private finishArguments(value: unknown): void {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-done";
    const done = z.object({ output_index: indexSchema, item_id: idSchema, name: z.string().min(1).max(64).optional(), arguments: z.string().max(32_000) }).parse(value);
    this.assertMember(done.output_index, done.item_id, "function_call");
    if (this.doneArguments.has(done.output_index)) throw fault("CHATGPT_OCR_INCOMPLETE");
    this.doneArguments.set(done.output_index, done);
  }

  private finishItem(value: unknown): void {
    const { diagnostic, fault } = this.options;
    diagnostic.path = "stream-done";
    const done = z.object({ output_index: indexSchema, item: itemSchema }).parse(value);
    this.assertMember(done.output_index, done.item.id, done.item.type);
    const added = this.addedItems.get(done.output_index);
    for (const key of ["role", "call_id", "namespace", "name"]) if (added?.[key] !== undefined && added[key] !== done.item[key]) throw fault("CHATGPT_OCR_INCOMPLETE");
    this.doneItems.set(done.output_index, done.item);
  }

  private complete(response: unknown): void {
    const { diagnostic, fault, model, accept } = this.options;
    this.definitive = true;
    diagnostic.path = "terminal-schema";
    const parsedTerminal = z.object({ id: z.string().min(1).max(256), model: ResponsesModelSchema,
      status: z.literal("completed").optional(), error: z.null().optional(), incomplete_details: z.null().optional(), output: z.array(z.unknown()).max(32), usage: z.unknown().optional(),
    }).safeParse(response);
    if (!parsedTerminal.success) {
      diagnostic.terminalIssues = { issues: parsedTerminal.error.issues.slice(0, 16).map(issue => ({ path: [inferenceShapeKey("response"), ...issue.path.map(inferenceShapeKey)].slice(0, 8), code: issue.code })),
        truncated: parsedTerminal.error.issues.length > 16 || parsedTerminal.error.issues.some(issue => issue.path.length > 7) };
      throw fault("CHATGPT_OCR_INCOMPLETE");
    }
    diagnostic.path = "output-schema";
    const items = [...this.doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
    if (items.length === 0 || this.doneItems.size !== this.addedItems.size || this.doneParts.size !== this.addedParts.size || items.some((_, index) => !this.doneItems.has(index))
      || terminalIdentityConflicts(parsedTerminal.data, model, this.responseIdentity)
      || parsedTerminal.data.output.length > 0 && canonicalJsonStringify(parsedTerminal.data.output) !== canonicalJsonStringify(items)) throw fault("CHATGPT_OCR_INCOMPLETE");
    const terminal = { ...parsedTerminal.data, output: items };
    if (diagnostic.operation === "assistant" && terminal.output.some(item => "content" in item && Array.isArray(item.content)
      && item.content.some((part: unknown) => typeof part === "object" && part !== null && "type" in part && part.type === "refusal"))) {
      diagnostic.path = "stream-refusal"; throw fault("CHATGPT_ASSISTANT_REFUSED");
    }
    reconcileDoneItems({ doneItems: this.doneItems, addedParts: this.addedParts,
      doneText: this.doneText, textDeltas: this.textDeltas, doneArguments: this.doneArguments, doneParts: this.doneParts }, fault);
    diagnostic.path = "output-schema";
    const output = this.textOutputIndex === undefined ? "" : [...this.doneText.values()]
      .filter(done => done.output_index === this.textOutputIndex).sort((a, b) => a.content_index - b.content_index).map(done => done.text).join("");
    this.result = accept(terminal, output, this.textOutputIndex, this.argumentDeltas); this.completed = true;
  }
}

function terminalIdentityConflicts(terminal: { id: string; model: string }, model: string, identity: { id: string; model: string } | undefined): boolean {
  return terminal.model !== model || identity !== undefined && (identity.id !== terminal.id || identity.model !== terminal.model);
}

function parseEvent(data: string, diagnostic: ChatGptInferenceDiagnostic) {
  diagnostic.path = "stream-json";
  const value: unknown = JSON.parse(data);
  const events = diagnostic.events ??= { types: [], truncated: false };
  const eventType = ChatGptStreamEventTypeSchema.safeParse(typeof value === "object" && value !== null && "type" in value ? value.type : undefined);
  if (events.types.length < 256) events.types.push(eventType.success ? eventType.data : "unknown");
  else events.truncated = true;
  if (eventType.success && eventType.data === "response.completed") diagnostic.terminalShape = inferenceTerminalShape(value);
  diagnostic.path = "stream-schema";
  return { value, event: eventSchema.parse(value) };
}

function providerFailure(event: ResponsesEvent, diagnostic: ChatGptInferenceDiagnostic): ProviderFailure {
  const failure = event.response?.error?.code != null ? event.response.error : event.error?.code != null ? event.error : event;
  diagnostic.path = event.type === "error" ? "stream-error" : event.type === "response.failed" ? "response-failed" : "response-incomplete";
  return { code: failure.code ?? undefined, resetAtSeconds: failure.resets_at ?? undefined,
    fallback: event.type === "response.incomplete" ? "CHATGPT_OCR_INCOMPLETE" : "CHATGPT_OCR_FAILED" };
}

interface DoneItems {
  readonly doneItems: ReadonlyMap<number, z.infer<typeof itemSchema>>;
  readonly addedParts: ReadonlyMap<string, string>;
  readonly doneText: ReadonlyMap<string, { item_id: string; text: string }>;
  readonly textDeltas: ReadonlyMap<string, string>;
  readonly doneArguments: ReadonlyMap<number, { item_id: string; name?: string; arguments: string }>;
  readonly doneParts: ReadonlyMap<string, { output_index: number; content_index: number; part: unknown }>;
}

function reconcileDoneItems(state: DoneItems, fault: DecoderOptions<unknown>["fault"]): void {
  const { doneItems, doneArguments, doneParts } = state;
  for (const [index, item] of doneItems) {
    if (item.type === "message") reconcileMessage(index, item, state, fault);
    if (item.type === "function_call") {
      const done = doneArguments.get(index);
      if (done?.item_id !== item.id || done.name !== undefined && done.name !== item.name || done.arguments !== item.arguments) throw fault("CHATGPT_OCR_INCOMPLETE");
    }
  }
  for (const done of doneParts.values()) {
    const message = z.object({ type: z.literal("message"), content: z.array(z.unknown()) }).parse(doneItems.get(done.output_index));
    if (canonicalJsonStringify(message.content[done.content_index]) !== canonicalJsonStringify(done.part)) throw fault("CHATGPT_OCR_INCOMPLETE");
  }
}

function reconcileMessage(index: number, item: z.infer<typeof itemSchema>, state: DoneItems, fault: DecoderOptions<unknown>["fault"]): void {
  const { addedParts, doneText, textDeltas } = state;
  const message = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).min(1).max(8) }).parse(item);
  for (const [contentIndex, part] of message.content.entries()) {
    const key = `${index}:${contentIndex}`, done = doneText.get(key);
    if (addedParts.get(key) !== part.type) throw fault("CHATGPT_OCR_INCOMPLETE");
    if (part.type === "output_text" && (done?.item_id !== item.id || done.text !== part.text
      || textDeltas.has(key) && textDeltas.get(key) !== part.text)) throw fault("CHATGPT_OCR_INCOMPLETE");
  }
}
