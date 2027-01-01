import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { AssistantM1Request } from "../../../src/models/dashboard/assistant.js";
import type { world } from "./assistant-service-world.js";

export type World = Awaited<ReturnType<typeof world>>;

export function thinking() {
  const entered = Promise.withResolvers<void>();
  let closed = false;
  const step = (_body: unknown, signal: AbortSignal | null | undefined) => new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => {
        closed = true;
        controller.error(signal.reason);
      }, { once: true });
      entered.resolve();
    },
  });
  return { step, entered: entered.promise, closed: () => closed };
}

export function chatOf(w: World) {
  const conversationId = w.create(), service = w.service();
  const now = () => w.account.clock.now().toISOString();
  const queue = () => w.storage.history.queueView(conversationId, now()) ?? assert.fail("queue missing");
  const rows = () => (w.storage.history.conversation(conversationId, now()) ?? assert.fail("chat missing")).messages;
  return {
    conversationId, queue, rows,
    add(text: string, extra: Partial<Pick<AssistantM1Request, "approvalMode" | "attachments" | "subjectRef">> = {}) {
      const request = { ...w.request(conversationId, text), ...extra };
      const result = w.service().changeTurn({ operation: "enqueue", request, expectedQueueRevision: queue().revision });
      return { id: request.messageId, result };
    },
    edit: (messageId: string, text: string) => w.service().changeTurn({ operation: "edit", conversationId, messageId, message: text,
      expectedQueueRevision: queue().revision }),
    steer: (messageId: string) => w.service().changeTurn({ operation: "steer", conversationId, messageId }),
    remove: (messageId: string) => w.service().changeTurn({ operation: "remove", conversationId, messageId, expectedQueueRevision: queue().revision }),
    async textFile(size: number) {
      const staged = await w.service().stage({ conversationId, contentType: "text/plain", name: `${randomUUID()}.txt`,
        read: () => Promise.resolve(new TextEncoder().encode("a".repeat(size))) }, new AbortController().signal);
      assert.ok(staged.state === "staged");
      return staged.attachment.id;
    },
    stop: (messageId: string) => w.service().changeTurn({ operation: "stop", conversationId, messageId }),
    served: async () => (await w.service().conversation(conversationId))?.turnQueue,
    order: () => rows().map(row => [row.role, row.role === "operator" ? row.id : row.payload.parts.map(part => part.kind).join(), row.delivery]),
    idle: () => vi.waitFor(() => {
      assert.equal(queue().activeId, null);
      assert.deepEqual(queue().items, []);
    }),
    close: () => service.closeQueuedTurns(),
  };
}

export const typed = (w: World, post: number) => (w.bodies[post] ?? assert.fail("missing model step")).input
  .flatMap(item => "role" in item && item.role === "user" && typeof item.content === "string" ? [item.content] : []);
export const outputs = (w: World, post: number) => (w.bodies[post] ?? assert.fail("missing model step")).input
  .flatMap(item => "type" in item && item.type === "function_call_output" ? [item.output] : []);
