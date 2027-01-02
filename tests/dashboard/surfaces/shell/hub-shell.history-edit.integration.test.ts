// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { createDashboardClient, createRowStore } from "../../../../src/dashboard/client/index.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createAssistantHistory } from "../../../../src/dashboard/surfaces/assistant/assistant-history-model.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { ChatGptAccountContext, createPreviewChatGptAccountPort } from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import {
  ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_FAILURES, AssistantHistoryOperationSchema, AssistantTurnOperationSchema,
  type AssistantHistoryOperation, type AssistantTurnOperation,
} from "../../../../src/models/dashboard/assistant.js";
import { assistantHistoryServer } from "../../../support/helpers/dashboard/assistant-history-server.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { commandBindingFixture } from "../../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { MeasurementFreeResizeObserver } from "../../../support/helpers/settings-storage-doctor-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const CHAT = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  sessionStorage.clear();
});
afterEach(() => {
  assistantOpen.set(false);
  vi.unstubAllGlobals();
});

function seedWaiting(server: ReturnType<typeof assistantHistoryServer>, conversationId = CHAT) {
  const now = server.now(), conversation = server.repository.conversation(conversationId, now);
  assert.ok(conversation);
  server.repository.changeQueue({ operation: "enqueue", expectedQueueRevision: 0, request: {
    conversationId, expectedRevision: conversation.revision, messageId: randomUUID(), message: "Pending answer",
  } }, now, { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
}

async function settleShell(): Promise<void> {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(100);
    else await new Promise(resolve => setTimeout(resolve, 100));
  });
}

type ShellOptions = Readonly<{
  title?: string;
  detail?: (id: string, response: Response) => Promise<Response>;
  draft?: (input: Extract<AssistantHistoryOperation, { operation: "draft" }>, write: () => Promise<Response>) => Promise<Response>;
}>;

function answerQueued(server: ReturnType<typeof assistantHistoryServer>, { request }: Extract<AssistantTurnOperation, { operation: "enqueue" }>) {
  const { repository, now } = server, { conversationId, messageId, message, expectedRevision, subjectRef, attachments } = request;
  const attempt = repository.accept({ conversationId, messageId, text: message, modelText: message, expectedRevision,
    subjectRef: subjectRef ?? null, attachments: attachments ?? [], proposalAnswer: null, now: now(), queued: true });
  assert.ok(attempt.state === "accepted");
  const text = "Ready to help.";
  assert.ok(repository.settle(attempt, {
    delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    reply: { id: randomUUID(), kind: "answer", parts: [{ kind: "text", runs: [{ kind: "plain", text }] }], modelText: text },
  }, now()));
}

async function shell(openAtOnce: boolean, commands?: DashboardCommandBinding, waiting?: string, options?: ShellOptions) {
  const server = assistantHistoryServer(), { app } = createFixtureBff();
  for (const [conversationId, title] of [[OTHER, "Other chat"], [CHAT, options?.title ?? "Saved chat"]] as const) {
    await server.client.assistantHistoryWrite({ operation: "create", conversationId, title });
  }
  const list = await server.client.assistantHistory();
  const revision = list.chats.find(chat => chat.id === CHAT)?.revision ?? assert.fail();
  await server.client.assistantHistoryWrite({ operation: "select", conversationId: CHAT, expectedRevision: revision });
  if (waiting !== undefined) seedWaiting(server, waiting);
  const opened = Promise.withResolvers<void>();
  if (!openAtOnce) opened.resolve();
  const connect = () => createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api/v1/assistant/", "");
    if (path === "history" && init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const operation = AssistantHistoryOperationSchema.parse(JSON.parse(init.body));
      const write = async () => Response.json(await server.client.assistantHistoryWrite(operation));
      return operation.operation === "draft" && options?.draft ? options.draft(operation, write) : write();
    }
    if (path === "turns" && init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const operation = AssistantTurnOperationSchema.parse(JSON.parse(init.body));
      if (operation.operation === "enqueue" && options?.title === "New chat") {
        const preference = { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT };
        assert.equal(server.repository.changeQueue(operation, server.now(), preference), true);
        answerQueued(server, operation);
      } else {
        assert.equal(operation.operation, "edit");
        assert.equal(server.repository.changeQueue(operation, server.now()), true);
      }
      return Response.json({ state: "updated" });
    }
    if ((init?.method ?? "GET") !== "GET" || path.startsWith("/")) return app.request(url, init);
    await opened.promise;
    if (path === "history") return Response.json(await server.client.assistantHistory());
    const id = path.split("/")[1];
    if (id === undefined) return app.request(url, init);
    const response = Response.json({ ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) });
    return options?.detail ? options.detail(id, response) : response;
  } });
  const client = connect();
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const shellNode = createElement(HubShell, { settingsOpen: false, commands });
  const account = createPreviewChatGptAccountPort();
  if (options) await account.signIn({ usePlan: true });
  const children = createElement(TooltipProvider, null, createElement(ToastProvider, null, options
    ? createElement(ChatGptAccountContext.Provider, { value: { ...account, mode: "live" } }, shellNode) : shellNode));
  await act(async () => root.render(createElement(DashboardClientProvider, { client, children })));
  if (openAtOnce) await act(async () => assistantOpen.set(true));
  opened.resolve();
  await settleShell();
  const created = () => server.repository.list(server.now()).selectedId ?? assert.fail();
  return { created, server, connect, settle: settleShell, close: async () => {
    await act(async () => root.unmount());
    host.remove();
    server.close();
  } };
}

async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector);
  assert.ok(button, selector);
  await act(async () => button.click());
}

function historyFeed() {
  const rows = createRowStore(), { binding } = commandBindingFixture(), serverId = randomUUID();
  const commands: DashboardCommandBinding = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  const report = (other: number) => rows.apply([{ model: "assistant", key: "chats", value: { state: "available",
    value: { serverId, change: other, chats: [{ id: CHAT, change: 1 }, { id: OTHER, change: other }] } } }]);
  report(1);
  return { commands, report };
}

async function confirmEdit(action: "Rename" | "Delete", original: string, title: string) {
  if (action === "Rename") {
    const field = document.querySelector<HTMLInputElement>('[aria-label="Chat title"]');
    assert.ok(field);
    assert.equal(field.value, original);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, title);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  } else {
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(original);
  }
  await click('[role="dialog"] button[type="submit"]');
  await settleShell();
}

async function editEvidence(client: Pick<ReturnType<typeof assistantHistoryServer>["client"], "assistantHistory">, id = OTHER) {
  const row = (await client.assistantHistory()).chats.find(chat => chat.id === id);
  assert.ok(row);
  return { expectedRevision: row.revision, expectedEditToken: row.editToken };
}

it.each(["Rename", "Delete"] as const)("pins the other chat's revision when %s opens and requires fresh confirmation after a refresh", async action => {
  const { commands, report } = historyFeed();
  const view = await shell(true, commands);
  const { client, repository, profileId, writes, now } = view.server;
  try {
    const peer = await createAssistantHistory(client, { getItem: () => null, removeItem() {} }, profileId, new AbortController().signal);
    const original = await editEvidence(client);
    await click('[aria-label="History"]');
    await click(`[aria-label="${action} chat Other chat"]`);
    await peer.chats.rename(OTHER, "Updated chat");
    const renamed = await client.assistantConversation(OTHER);
    await client.assistantHistoryWrite({ operation: "local", conversationId: OTHER, expectedRevision: renamed.revision, messageId: randomUUID(), text: "New reply" });
    seedWaiting(view.server, OTHER);
    const updated = await client.assistantConversation(OTHER), queue = repository.queueView(OTHER, now());
    expect(updated.messages).toHaveLength(1);
    expect(queue?.items).toHaveLength(1);
    await act(async () => report(2));
    await view.settle();
    expect(document.querySelector(".hub-history")?.textContent).toContain("Updated chat");

    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    const start = writes.length;
    await confirmEdit(action, "Other chat", "Reviewed chat");
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: OTHER, ...original }]);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    expect(await client.assistantConversation(OTHER)).toEqual(updated);
    expect(repository.queueView(OTHER, now())).toEqual(queue);
    expect(view.created()).toBe(CHAT);

    const fresh = await editEvidence(client);
    expect(fresh.expectedRevision).toBe(updated.revision);
    await click(`[aria-label="${action} chat Updated chat"]`);
    await confirmEdit(action, "Updated chat", "Reviewed chat");
    expect(writes.slice(start + 1)).toEqual([{ ...request, conversationId: OTHER, ...fresh }]);
    assert.equal(document.querySelector(".hub-history [role=alert]"), null);
    const saved = repository.conversation(OTHER, now());
    if (action === "Rename") {
      expect(saved?.title).toBe("Reviewed chat");
      expect(saved?.messages).toEqual(updated.messages);
      expect(document.querySelector(".hub-history")?.textContent).toContain("Reviewed chat");
    } else {
      expect(saved).toBeUndefined();
      expect(document.querySelector(".hub-history")?.textContent).not.toContain("Updated chat");
    }
  } finally { await view.close(); }
});

it.each([
  ["Rename", "draft"], ["Delete", "draft"], ["Rename", "queue"], ["Delete", "queue"],
] as const)("refuses %s after a peer changes only the %s and accepts fresh confirmation", async (action, changed) => {
  const { commands } = historyFeed();
  const view = await shell(true, commands, changed === "queue" ? OTHER : undefined);
  const { client, repository, writes, now } = view.server;
  const peer = view.connect();
  try {
    const original = await editEvidence(client);
    await click('[aria-label="History"]');
    await click(`[aria-label="${action} chat Other chat"]`);
    if (changed === "draft") {
      expect(await peer.assistantHistoryWrite?.({ operation: "draft", conversationId: OTHER,
        draft: "Peer draft", composer: "Peer composer" })).toEqual({ state: "saved", conversationId: OTHER, revision: original.expectedRevision });
    } else {
      const queue = (await peer.assistantConversation?.(OTHER))?.turnQueue, waiting = queue?.items[0];
      assert.ok(queue && waiting);
      expect(await peer.assistantChangeTurn?.({ operation: "edit", conversationId: OTHER, expectedQueueRevision: queue.revision,
        messageId: waiting.messageId, message: "Peer waiting message" })).toEqual({ state: "updated" });
    }
    const updated = await client.assistantConversation(OTHER), queue = repository.queueView(OTHER, now());
    const fresh = await editEvidence(client);
    expect(fresh.expectedRevision).toBe(original.expectedRevision);
    expect(fresh.expectedEditToken).not.toBe(original.expectedEditToken);
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    const start = writes.length;
    await confirmEdit(action, "Other chat", "Reviewed chat");
    expect(writes.slice(start)).toEqual([{ ...request, conversationId: OTHER, ...original }]);
    expect(document.querySelector(".hub-history [role=alert]")?.textContent).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(await client.assistantConversation(OTHER)).toEqual(updated);
    expect(repository.queueView(OTHER, now())).toEqual(queue);
    expect(view.created()).toBe(CHAT);
    assert.equal(document.querySelector('[role="dialog"]'), null);

    await click(`[aria-label="${action} chat Other chat"]`);
    await confirmEdit(action, "Other chat", "Reviewed chat");
    expect(writes.slice(start + 1)).toEqual([{ ...request, conversationId: OTHER, ...fresh }]);
    assert.equal(document.querySelector(".hub-history [role=alert]"), null);
    if (action === "Rename") {
      expect(await client.assistantConversation(OTHER)).toEqual({ ...updated, title: "Reviewed chat", revision: updated.revision + 1 });
      expect(repository.queueView(OTHER, now())).toEqual(queue);
    } else {
      expect(repository.conversation(OTHER, now())).toBeUndefined();
      expect(repository.queueView(OTHER, now())).toBeUndefined();
    }
  } finally { await view.close(); }
});

async function typeDraft(text: string) {
  const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
  assert.ok(field && !field.disabled);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

it.each(["Rename", "Delete"] as const)("waits for the current chat's autosave before opening %s", async action => {
  const hold = Promise.withResolvers<void>();
  let started = false;
  const view = await shell(true, undefined, undefined, {
    draft: async (_input, write) => {
      started = true;
      await hold.promise;
      return write();
    },
  });
  const { client, writes, repository, now } = view.server;
  try {
    const original = await editEvidence(client, CHAT);
    await typeDraft("Keep this draft");
    expect(started).toBe(true);
    if (action === "Delete") {
      await click('#hub-panel-assistant [aria-label="History"]');
      await click('[aria-label="Rename chat Other chat"]');
      expect(document.querySelector('[aria-label="Chat title"]')).not.toBeNull();
      await click('[role="dialog"] button[type="button"]');
    }
    const selector = action === "Rename" ? "#hub-panel-assistant .hub-chat-title" : '[aria-label="Delete chat Saved chat"]';
    const trigger = document.querySelector<HTMLButtonElement>(selector);
    assert.ok(trigger);
    await act(async () => trigger.focus());
    const start = writes.length;
    await click(selector);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(writes.slice(start)).toEqual([]);
    await act(async () => hold.resolve());
    const fresh = await editEvidence(client, CHAT);
    expect(fresh.expectedRevision).toBe(original.expectedRevision);
    expect(fresh.expectedEditToken).not.toBe(original.expectedEditToken);
    expect((await client.assistantConversation(CHAT)).composer).toBe("Keep this draft");
    await confirmEdit(action, "Saved chat", "Reviewed chat");
    const request = action === "Rename" ? { operation: "rename", title: "Reviewed chat" } : { operation: "clear" };
    expect(writes.slice(start)).toEqual([
      { operation: "draft", conversationId: CHAT, draft: "Keep this draft", composer: "Keep this draft" },
      { ...request, conversationId: CHAT, ...fresh },
    ]);
    if (action === "Rename") {
      expect(await client.assistantConversation(CHAT)).toMatchObject({ title: "Reviewed chat", composer: "Keep this draft" });
      expect(document.activeElement).toBe(trigger);
    } else {
      expect(repository.conversation(CHAT, now())).toBeUndefined();
      expect((await client.assistantConversation(OTHER)).title).toBe("Other chat");
    }
  } finally {
    hold.resolve();
    await view.close();
  }
});

it.each(["save fails", "peer updates", "operator types again", "save fails after newer typing"] as const)("leaves confirmation closed when the pending draft %s", async outcome => {
  const hold = Promise.withResolvers<void>(), checking = Promise.withResolvers<void>();
  const failed = outcome === "save fails" || outcome === "save fails after newer typing";
  const typedAgain = outcome === "operator types again" || outcome === "save fails after newer typing";
  let started = false, delayDetail = false;
  const view = await shell(true, undefined, undefined, {
    detail: async (id, response) => {
      if (delayDetail && id === CHAT) await checking.promise;
      return response;
    },
    draft: async (_input, write) => {
      const response = await write();
      started = true;
      await hold.promise;
      if (failed) throw Error("Synthetic lost draft response");
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    const field = await typeDraft("First draft");
    expect(started).toBe(true);
    await click("#hub-panel-assistant .hub-chat-title");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    if (outcome === "peer updates") {
      const result = await client.assistantHistoryWrite({ operation: "draft", conversationId: CHAT, draft: "Peer text", composer: "Peer text" });
      expect(result.state).toBe("saved");
      delayDetail = true;
    }
    if (typedAgain) await typeDraft("Later draft");
    const requestCount = writes.length;
    await act(async () => hold.resolve());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const next = typedAgain ? "Later draft" : "First draft";
    expect(field.value).toBe(next);
    expect((await client.assistantConversation(CHAT)).composer).toBe(outcome === "peer updates" ? "Peer text" : failed ? "First draft" : next);
    expect(writes.slice(requestCount)).toEqual(outcome === "operator types again"
      ? [{ operation: "draft", conversationId: CHAT, draft: next, composer: next }] : []);
    if (failed) {
      expect(document.querySelector("#hub-panel-assistant")?.textContent).toContain("Chat not saved");
      await click("#hub-panel-assistant .hub-chat-title");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(writes.slice(requestCount)).toEqual([]);
      if (typedAgain) {
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
        expect(field.value).toBe("Later draft");
        expect(writes.slice(requestCount)).toEqual([]);
      }
    }
    if (outcome === "peer updates") {
      await act(async () => checking.resolve());
      expect(field.value).toBe("Peer text");
      expect(writes.slice(requestCount)).toEqual([]);
      const fresh = await editEvidence(client, CHAT);
      await click("#hub-panel-assistant .hub-chat-title");
      await confirmEdit("Rename", "Saved chat", "Reviewed chat");
      expect(writes.slice(requestCount)).toEqual([{ operation: "rename", conversationId: CHAT, title: "Reviewed chat", ...fresh }]);
    }
  } finally {
    hold.resolve();
    checking.resolve();
    await view.close();
  }
});

it.each(["saved", "uncertain"] as const)("requires a saved coalesced composer clear before automatic naming when the clear is %s", async outcome => {
  const holdDraft = Promise.withResolvers<void>(), holdClear = Promise.withResolvers<void>();
  let clearing = false;
  const view = await shell(true, undefined, undefined, {
    title: "New chat",
    draft: async (input, write) => {
      if (input.composer !== "") {
        await holdDraft.promise;
        return write();
      }
      const response = await write();
      clearing = true;
      await holdClear.promise;
      if (outcome === "uncertain") throw Error("Synthetic lost composer clear response");
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    const title = "What can I do here?";
    const field = await typeDraft(title);
    const start = writes.length;
    await click('[aria-label="Send message"]');
    expect(document.querySelector('[role="log"]')?.textContent).toContain("Ready to help.");
    expect(field.value).toBe("");
    expect(writes.slice(start)).toEqual([]);
    await act(async () => holdDraft.resolve());
    expect(clearing).toBe(true);
    const fresh = await editEvidence(client, CHAT);
    const saved = await client.assistantConversation(CHAT);
    expect(saved).toMatchObject({ title: "New chat", composer: "" });
    expect(saved.messages).toHaveLength(2);
    expect(document.querySelector(".hub-chat-title")?.textContent).toBe("New chat");
    await act(async () => holdClear.resolve());
    const expected = [
      { operation: "draft", conversationId: CHAT, draft: title, composer: title },
      { operation: "draft", conversationId: CHAT, draft: title, composer: "" },
    ];
    if (outcome === "saved") {
      expect(writes.slice(start)).toEqual([...expected, { operation: "rename", conversationId: CHAT, title, ...fresh }]);
      expect(await client.assistantConversation(CHAT)).toEqual({ ...saved, title, revision: saved.revision + 1 });
      expect(document.querySelector(".hub-chat-title")?.textContent).toBe(title);
    } else {
      expect(document.querySelector("#hub-panel-assistant")?.textContent).toContain("Chat not saved");
      expect(document.querySelector(".hub-chat-title")?.textContent).toBe("New chat");
      expect(await client.assistantConversation(CHAT)).toEqual(saved);
      await view.settle();
      expect(writes.slice(start)).toEqual(expected);
    }
  } finally {
    holdDraft.resolve();
    holdClear.resolve();
    await view.close();
  }
});

it("keeps a saved composer when an equal-revision detail read settles late", async () => {
  const release = Promise.withResolvers<void>();
  let armed = false, held = false;
  const view = await shell(true, undefined, CHAT, {
    detail: async (id, response) => {
      if (id === CHAT && armed) {
        armed = false;
        held = true;
        await release.promise;
      }
      return response;
    },
  });
  const { client, writes } = view.server;
  try {
    armed = true;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(held).toBe(true);
    const original = await editEvidence(client, CHAT);
    const field = await typeDraft("Saved while the read waited");
    const saved = await editEvidence(client, CHAT);
    expect(saved.expectedRevision).toBe(original.expectedRevision);
    expect(saved.expectedEditToken).not.toBe(original.expectedEditToken);
    await act(async () => release.resolve());
    expect(field.value).toBe("Saved while the read waited");
    const count = writes.length;
    await click("#hub-panel-assistant .hub-chat-title");
    await confirmEdit("Rename", "Saved chat", "Reviewed chat");
    expect(writes.slice(count)).toEqual([{ operation: "rename", conversationId: CHAT, title: "Reviewed chat", ...saved }]);
    expect((await client.assistantConversation(CHAT)).composer).toBe("Saved while the read waited");
  } finally {
    release.resolve();
    await view.close();
  }
});

it("releases the failed draft notice only after the list verifies a peer deletion", async () => {
  const view = await shell(true, undefined, undefined, {
    draft: async (input, write) => {
      const response = await write();
      if (input.conversationId === CHAT) throw Error("Synthetic lost draft response");
      return response;
    },
  });
  const { client, writes } = view.server;
  const panel = () => document.querySelector("#hub-panel-assistant");
  try {
    await typeDraft("Draft with a lost response");
    expect(panel()?.textContent).toContain("Chat not saved");
    await click('#hub-panel-assistant [aria-label="History"]');
    await click(".hub-chat-open:not([aria-current])");
    await typeDraft("A different chat saved");
    expect(panel()?.textContent).toContain("Chat not saved");
    expect((await client.assistantConversation(OTHER)).composer).toBe("A different chat saved");
    const peer = view.connect(), at = await editEvidence(client, CHAT);
    expect(await peer.assistantHistoryWrite?.({ operation: "clear", conversationId: CHAT, ...at })).toMatchObject({ state: "cleared" });
    expect(panel()?.textContent).toContain("Chat not saved");
    const count = writes.length;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await view.settle();
    expect(panel()?.textContent).not.toContain("Chat not saved");
    expect(writes.slice(count)).toEqual([]);
    await click('#hub-panel-assistant [aria-label="History"]');
    expect(document.querySelector(".hub-history")?.textContent).not.toContain("Saved chat");
  } finally { await view.close(); }
});

it.each(["peer draft", "local typing"] as const)("requires coherent detail and a fresh confirmation after %s during refresh", async source => {
  const release = Promise.withResolvers<void>();
  let armed = false, held = false;
  const view = await shell(true, undefined, CHAT, {
    detail: async (id, response) => {
      if (id === CHAT && armed) {
        armed = false;
        held = true;
        await release.promise;
      }
      return response;
    },
  });
  const { client, repository, now, writes } = view.server, peer = view.connect();
  try {
    const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
    assert.ok(field);
    const original = await editEvidence(client, CHAT);
    await click('#hub-panel-assistant [aria-label="History"]');
    const remove = '[aria-label="Delete chat Saved chat"]';
    await click(remove);
    const queue = repository.queueView(CHAT, now()), waiting = queue?.items[0];
    assert.ok(queue && waiting);
    expect(await peer.assistantChangeTurn?.({ operation: "edit", conversationId: CHAT, expectedQueueRevision: queue.revision,
      messageId: waiting.messageId, message: "Peer waiting message" })).toEqual({ state: "updated" });
    armed = true;
    const count = writes.length;
    await click('[role="dialog"] button[type="submit"]');
    expect(held).toBe(true);
    await click('[role="dialog"] button[type="button"]');
    await click(remove);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const text = source === "local typing" ? "Local follow-up" : "Peer composer";
    const draft = { operation: "draft", conversationId: CHAT, draft: text, composer: text } as const;
    if (source === "local typing") {
      await click('#hub-shell-assistant > header [aria-label="History"]');
      await typeDraft(text);
      await click('#hub-panel-assistant [aria-label="History"]');
    } else {
      expect(await peer.assistantHistoryWrite?.(draft)).toMatchObject({ state: "saved" });
    }
    const fresh = await editEvidence(client, CHAT);
    await act(async () => release.resolve());
    expect(field.value).toBe(source === "local typing" ? text : "");
    expect(writes.slice(count)).toEqual([{ operation: "clear", conversationId: CHAT, ...original }, draft]);

    await click(remove);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(field.value).toBe(text);
    expect(document.querySelector('[data-assistant-queued]')?.textContent).toContain("Peer waiting message");
    expect(writes.slice(count + 2)).toEqual([]);
    await click(remove);
    await confirmEdit("Delete", "Saved chat", "");
    expect(writes.slice(count + 2)).toEqual([{ operation: "clear", conversationId: CHAT, ...fresh }]);
    expect(repository.conversation(CHAT, now())).toBeUndefined();
  } finally {
    release.resolve();
    await view.close();
  }
});
