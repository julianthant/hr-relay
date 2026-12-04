import assert from "node:assert/strict";
import { it } from "vitest";
import { ChatGptDeliveryUncertainError, type ChatGptAccountService } from "../../../src/backend/accounts/chatgpt-account-service.js";
import type { AssistantInferenceRequest } from "../../../src/models/dashboard/assistant.js";
import { completedResponseStream, partialTextStream } from "../../support/helpers/chatgpt-response-stream.js";
import { syntheticAssistantResponse, syntheticAssistantTools } from "../../support/helpers/assistant-function-fixtures.js";
import { chatGptFixture } from "../../support/helpers/chatgpt-account-fixtures.js";

const model = "gpt-6.1-sol";
const assistant: AssistantInferenceRequest = { model, reasoning: { effort: "medium" },
  input: [{ role: "user", content: "Synthetic request" }], tools: syntheticAssistantTools };
const image = { model, instruction: "Read the synthetic form", input: { kind: "image" as const, mediaType: "image/png" as const, base64: "YQ==" } };
const eventStreamHeaders = { "content-type": "text/event-stream" };

function infer(service: ChatGptAccountService, operation: "assistant" | "ocr", signal?: AbortSignal) {
  return operation === "assistant" ? service.inferAssistant(assistant, signal)
    : service.withOcrOperation(scope => scope.extractText(image), signal);
}

it.each(["assistant", "ocr"] as const)("%s reconciles response identity across split SSE chunks", async operation => {
  const f = await chatGptFixture(), responseId = "resp_fragmented";
  const message = { id: "msg_fragmented", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "Synthetic café" }] };
  const completed = completedResponseStream([message], model, responseId);
  const respond = (progressId: string) => {
    const created = { type: "response.created", response: { id: responseId, model } };
    const progress = { type: "response.in_progress", response: { id: progressId, model } };
    const prefix = `data: ${JSON.stringify(created)}\n\ndata: ${JSON.stringify(progress)}\n\n`;
    const bytes = new TextEncoder().encode((prefix + completed).replaceAll("\n", "\r\n"));
    const splitCrlf = bytes.indexOf(0x0d) + 1, splitAccent = bytes.indexOf(0xc3) + 1;
    assert.ok(splitCrlf > 0 && splitAccent > splitCrlf);
    f.setResponse(() => new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.subarray(0, splitCrlf));
      controller.enqueue(bytes.subarray(splitCrlf, splitAccent));
      controller.enqueue(bytes.subarray(splitAccent));
      controller.close();
    } }), { headers: eventStreamHeaders }));
  };
  try {
    await f.connected();
    respond(responseId);
    assert.deepEqual(await infer(f.service, operation), operation === "assistant"
      ? { responseId, model, output: [message], usage: { state: "unavailable", reason: "missing" } }
      : { responseId, model, text: "Synthetic café" });

    respond("resp_foreign");
    await assert.rejects(infer(f.service, operation), { code: "CHATGPT_OCR_INCOMPLETE" });
  } finally { await f.cleanup(); }
});

it("returns a finalized function call to Assistant and refuses it as OCR text", async () => {
  const f = await chatGptFixture();
  const call = syntheticAssistantResponse({ action: "answer", text: "Synthetic answer", citations: [] }, model, "call_synthetic");
  try {
    await f.connected();
    f.setSse(completedResponseStream(call.output, call.model, call.responseId));
    assert.deepEqual(await f.service.inferAssistant(assistant), call);
    await assert.rejects(f.service.withOcrOperation(scope => scope.extractText(image)), { code: "CHATGPT_OCR_INCOMPLETE" });
  } finally { await f.cleanup(); }
});

it.each(["assistant", "ocr"] as const)("%s waits for reader closure on cancellation after partial output", async operation => {
  const f = await chatGptFixture(), abort = new AbortController();
  const reading = Promise.withResolvers<void>(), cancelling = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let sentPartial = false, cancelCalls = 0;
  const partial = new TextEncoder().encode(partialTextStream("Synthetic partial"));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sentPartial) { reading.resolve(); return; }
      sentPartial = true;
      controller.enqueue(partial);
    },
    async cancel() { cancelCalls++; cancelling.resolve(); await release.promise; },
  }, { highWaterMark: 0 });
  try {
    await f.connected();
    f.setResponse(() => new Response(body, { headers: eventStreamHeaders }));
    const pending = infer(f.service, operation, abort.signal);
    const rejected = assert.rejects(pending, (error: unknown) => {
      assert.equal(body.locked, false);
      return error instanceof Error && "code" in error && error.code === "CHATGPT_OCR_CANCELLED";
    });
    assert.equal(await Promise.race([reading.promise.then(() => "reading"), rejected.then(() => "rejected")]), "reading");
    abort.abort();
    assert.equal(await Promise.race([cancelling.promise.then(() => "cancelling"), rejected.then(() => "rejected")]), "cancelling");
    assert.equal(body.locked, true);
    release.resolve();
    await rejected;
    assert.equal(cancelCalls, 1);
  } finally { release.resolve(); abort.abort(); await f.cleanup(); }
});

it.each(["assistant", "ocr"] as const)("%s closes the stream before invoking a failing diagnostic writer", async operation => {
  const f = await chatGptFixture();
  let cancelCalls = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":\n\n')); },
    cancel() { cancelCalls++; },
  });
  const diagnosticError = new Error("Synthetic diagnostic write failure");
  const writes: { locked: boolean; cancelCalls: number; path: string | undefined }[] = [];
  try {
    await f.connected();
    f.setResponse(() => new Response(body, { headers: eventStreamHeaders }));
    f.service.setDebugEvents({ emit(event) {
      writes.push({ locked: body.locked, cancelCalls, path: event.chatGptInference?.path });
      throw diagnosticError;
    } });
    if (operation === "assistant") {
      await assert.rejects(infer(f.service, operation), (error: unknown) => error instanceof ChatGptDeliveryUncertainError
        && error.code === "CHATGPT_OCR_INCOMPLETE" && error.cause === diagnosticError);
    } else {
      await assert.rejects(infer(f.service, operation), { code: "CHATGPT_DIAGNOSTICS_UNAVAILABLE" });
    }
    assert.deepEqual(writes, [{ locked: false, cancelCalls: 1, path: "stream-json" }]);
  } finally { await f.cleanup(); }
});
