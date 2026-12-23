import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { AssistantTransportRequestSchema, clientDoor, withServedAssistant, type ServedAssistantFixture } from "../../../../support/helpers/backend/served-assistant.js";
import { completedResponseStream } from "../../../../support/helpers/chatgpt-response-stream.js";

function heldReply(transport: ServedAssistantFixture["transport"]) {
  const release = Promise.withResolvers<void>();
  const asked = vi.fn();
  transport.setResponse(init => {
    if (typeof init.body !== "string") throw new Error("synthetic request body required");
    const { model } = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
    asked();
    const output = [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Noted." }] }];
    const body = new ReadableStream<Uint8Array>({ async start(controller) {
      await release.promise;
      controller.enqueue(new TextEncoder().encode(completedResponseStream(output, model, "resp_held")));
      controller.close();
    } });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });
  return { asked, release: release.resolve };
}

function chatChange(line: string, chatId: string): number | undefined {
  if (!line.startsWith("data:")) return undefined;
  const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(line.slice("data:".length)));
  const rows = envelope.type === "snapshot" || envelope.type === "change" ? envelope.rows : [];
  const changes = rows.flatMap(row => row.model === "assistant" && row.value.state === "available" ? row.value.value.chats : []);
  return changes.findLast(({ id }) => id === chatId)?.change;
}

async function followChat({ origin, originalFetch, clock }: ServedAssistantFixture, chatId: string) {
  const closed = new AbortController();
  const day = clock.now().toISOString().slice(0, 10);
  const response = await originalFetch(`${origin}/events/v1?topics=dashboard-day:${day}`, { signal: closed.signal });
  assert.ok(response.body);
  let latest = 0;
  const read = async (body: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let held = "";
    for await (const chunk of body) {
      held += decoder.decode(chunk, { stream: true });
      const lines = held.split("\n");
      held = lines.pop() ?? "";
      for (const line of lines) latest = chatChange(line, chatId) ?? latest;
    }
  };
  const reading = read(response.body).catch((error: unknown) => {
    if (!closed.signal.aborted) throw error;
  });
  return {
    latest: () => latest,
    close: () => {
      closed.abort();
      return reading;
    },
  };
}

it("streams a chat change when a message is stored and again when its reply is", async () => {
  await withServedAssistant(async fixture => {
    const conversationId = randomUUID();
    const { asked, release } = heldReply(fixture.transport);
    const door = clientDoor(createDashboardClient({ baseUrl: fixture.origin }));
    await door.history({ operation: "create", conversationId, title: "Chat" });
    const chat = await followChat(fixture, conversationId);
    try {
      await vi.waitFor(() => assert.ok(chat.latest() > 0), { timeout: 5_000 });
      const created = chat.latest();
      const reply = door.respond({ conversationId, expectedRevision: 1, messageId: randomUUID(), message: "Hello" });
      await vi.waitFor(() => assert.equal(asked.mock.calls.length, 1), { timeout: 5_000 });
      await vi.waitFor(() => assert.ok(chat.latest() > created), { timeout: 5_000 });
      const accepted = chat.latest();
      release();
      await reply;
      await vi.waitFor(() => assert.ok(chat.latest() > accepted), { timeout: 5_000 });
    } finally {
      release();
      await chat.close();
    }
  });
});
