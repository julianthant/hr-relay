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
import { AssistantLauncher } from "../../../../src/dashboard/surfaces/shell/assistant-launcher.js";
import { assistantNeeds, assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_FAILURES, AssistantHistoryOperationSchema, AssistantRunWatchEventSchema } from "../../../../src/models/dashboard/assistant.js";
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

function servedRows(rows = createRowStore()): DashboardCommandBinding {
  const { binding } = commandBindingFixture();
  rows.apply([{ model: "assistant", key: "chats", value: { state: "available", value: { serverId: randomUUID(), change: 4, chats: [{ id: CHAT, change: 4 }] } } }]);
  return { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
}

function seedWaiting(server: ReturnType<typeof assistantHistoryServer>) {
  const now = server.now(), conversation = server.repository.conversation(CHAT, now);
  assert.ok(conversation);
  server.repository.changeQueue({ operation: "enqueue", expectedQueueRevision: 0, request: {
    conversationId: CHAT, expectedRevision: conversation.revision, messageId: randomUUID(), message: "Pending answer",
  } }, now, { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
}

async function settleShell(): Promise<void> {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(100);
    else await new Promise(resolve => setTimeout(resolve, 100));
  });
}

async function shell(openAtOnce: boolean, commands?: DashboardCommandBinding, waiting = false) {
  const server = assistantHistoryServer(), { app } = createFixtureBff();
  for (const [conversationId, title] of [[OTHER, "Other chat"], [CHAT, "Saved chat"]] as const) {
    await server.client.assistantHistoryWrite({ operation: "create", conversationId, title });
  }
  const list = await server.client.assistantHistory();
  const revision = list.chats.find(chat => chat.id === CHAT)?.revision ?? assert.fail();
  await server.client.assistantHistoryWrite({ operation: "select", conversationId: CHAT, expectedRevision: revision });
  if (waiting) seedWaiting(server);
  let paths: string[] = [];
  const opened = Promise.withResolvers<void>();
  if (!openAtOnce) opened.resolve();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api/v1/assistant/", "");
    if (path === "history" && init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      return Response.json(await server.client.assistantHistoryWrite(AssistantHistoryOperationSchema.parse(JSON.parse(init.body))));
    }
    if ((init?.method ?? "GET") !== "GET" || path.startsWith("/")) return app.request(url, init);
    paths.push(path);
    await opened.promise;
    if (path === "history") return Response.json(await server.client.assistantHistory());
    const id = path.split("/")[1];
    if (id === undefined) return app.request(url, init);
    return Response.json({ ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) });
  } });
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const children = createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false, commands }), createElement(AssistantLauncher)));
  await act(async () => root.render(createElement(DashboardClientProvider, { client, children })));
  if (openAtOnce) await act(async () => assistantOpen.set(true));
  opened.resolve();
  await settleShell();
  const reads = () => {
    const read = paths.filter(path => path === "history" || path.startsWith("conversations/")).sort();
    paths = [];
    return read;
  };
  const created = () => server.repository.list(server.now()).selectedId ?? assert.fail();
  return { reads, created, server, all: () => [...paths], settle: settleShell, close: async () => {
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

function holdSelection({ client }: ReturnType<typeof assistantHistoryServer>, id: string) {
  const write = client.assistantHistoryWrite.bind(client), held = Promise.withResolvers<void>();
  vi.spyOn(client, "assistantHistoryWrite").mockImplementation(async input => {
    const result = await write(input);
    if (input.operation === "select" && input.conversationId === id) await held.promise;
    return result;
  });
  return () => act(async () => held.resolve());
}

async function readsClosedThenOpened(commands?: DashboardCommandBinding) {
  const view = await shell(false, commands);
  try {
    expect(view.all()).not.toContain("models");
    expect(view.all()).not.toContain("activity");
    expect(view.reads()).toEqual([`conversations/${CHAT}`, "history"]);
    await act(async () => assistantOpen.set(true));
    await view.settle();
    expect(view.reads()).toEqual([`conversations/${CHAT}`, "history"]);
  } finally { await view.close(); }
}

it("reads the chat list and the open chat once while the panel is closed, and once more on opening, with a change feed that is already served", () =>
  readsClosedThenOpened(servedRows()));

it("reads the chat list and the open chat once while the panel is closed, and once more on opening, without a change feed", () =>
  readsClosedThenOpened());

it("reads a new chat once when the change feed is already served", async () => {
  const view = await shell(true, servedRows());
  try {
    view.reads();
    await act(async () => document.querySelector<HTMLButtonElement>('#hub-panel-assistant [aria-label="New chat"]')?.click());
    await view.settle();
    const created = view.created();
    expect(view.reads()).toEqual([`conversations/${created}`, "history"]);
  } finally { await view.close(); }
});

it("reads the chat list and the open chat once when the panel opens before the first read answers", async () => {
  const view = await shell(true);
  try {
    expect(view.reads()).toEqual([`conversations/${CHAT}`, "history"]);
  } finally { await view.close(); }
});

const pressShortcut = () => act(async () => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true }));
});
it.each([
  ["Back", () => click('.hub-slot-header [aria-label="History"]'), "Saved chat", "Saved chat"],
  ["Close", () => click('.hub-slot-header [aria-label="Close assistant"]'), undefined, "Saved chat"],
  ["the launcher closes the panel", () => click("[data-assistant-launcher]"), undefined, undefined],
  ["the shortcut closes the panel", pressShortcut, undefined, undefined],
])("sends one pending selection and ignores its late completion after %s", async (_, leave, left, reopened) => {
  const view = await shell(true);
  const release = holdSelection(view.server, OTHER);
  const shown = () => document.querySelector("#hub-shell-assistant:not([hidden]) [data-hub-assistant-slot]:not([hidden]) .hub-chat-title")?.textContent;
  const pending = '.hub-chat-row[data-current="false"] .hub-chat-open';
  try {
    await click('#hub-panel-assistant [aria-label="History"]');
    const before = view.server.writes.length;
    await click(pending);
    await click(pending);
    await view.settle();
    expect(view.server.writes.slice(before)).toMatchObject([{ operation: "select", conversationId: OTHER }]);
    expect(shown()).toBeUndefined();
    await leave();
    await view.settle();
    expect(assistantOpen.get()).toBe(left !== undefined);
    expect(shown()).toBe(left);
    await act(async () => assistantOpen.set(true));
    await view.settle();
    expect(shown()).toBe(reopened);
    view.reads();
    await release();
    await view.settle();
    expect(view.reads()).toEqual([]);
    expect(shown()).toBe(reopened);
    expect(document.querySelector("#hub-shell-assistant .hub-chat-title")?.textContent).toBe("Saved chat");
  } finally {
    await release();
    await view.close();
  }
});

it("keeps History open on a newer choice until the earlier request settles, then saves and opens the newer chat", async () => {
  const view = await shell(true);
  const { client } = view.server, write = client.assistantHistoryWrite.bind(client), held = Promise.withResolvers<void>();
  const sent = vi.spyOn(client, "assistantHistoryWrite").mockImplementationOnce(async input => {
    await held.promise;
    return write(input);
  });
  const shown = () => document.querySelector("#hub-shell-assistant:not([hidden]) [data-hub-assistant-slot]:not([hidden]) .hub-chat-title")?.textContent;
  try {
    await click('#hub-panel-assistant [aria-label="History"]');
    const before = view.server.writes.length;
    await click('.hub-chat-row[data-current="false"] .hub-chat-open');
    await click('.hub-chat-row[data-current="true"] .hub-chat-open');
    await view.settle();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(shown()).toBeUndefined();
    await act(async () => held.resolve());
    await view.settle();
    expect(shown()).toBe("Saved chat");
    expect(view.server.writes.slice(before)).toMatchObject([{ operation: "select", conversationId: OTHER }, { operation: "select", conversationId: CHAT }]);
    expect(view.created()).toBe(CHAT);
  } finally {
    await act(async () => held.resolve());
    await view.close();
  }
});

async function editEvidence(client: Pick<ReturnType<typeof assistantHistoryServer>["client"], "assistantHistory">) {
  const row = (await client.assistantHistory()).chats.find(chat => chat.id === OTHER);
  assert.ok(row);
  return { expectedRevision: row.revision, expectedEditToken: row.editToken };
}

function historyFeed() {
  const rows = createRowStore(), { binding } = commandBindingFixture(), serverId = randomUUID();
  const commands: DashboardCommandBinding = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  const report = (other: number) => rows.apply([{ model: "assistant", key: "chats", value: { state: "available",
    value: { serverId, change: other, chats: [{ id: CHAT, change: 1 }, { id: OTHER, change: other }] } } }]);
  report(1);
  return { commands, report };
}

it("pauses conversation polling in Chat History and keeps the visible history list current", async () => {
  vi.useFakeTimers();
  const { commands, report } = historyFeed();
  try {
    const view = await shell(true, commands, true);
    try {
      view.reads();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(view.reads()).toEqual([`conversations/${CHAT}`]);
      await click('#hub-panel-assistant [aria-label="History"]');
      assert.ok(document.querySelector(".hub-history"));
      assert.ok(document.querySelector("[data-hub-assistant-slot][hidden]"));
      expect(view.reads()).toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(view.reads()).toEqual([]);

      const now = view.server.now(), other = view.server.repository.conversation(OTHER, now);
      assert.ok(other);
      await view.server.client.assistantHistoryWrite({
        operation: "rename", conversationId: OTHER, ...await editEvidence(view.server.client), title: "Updated chat",
      });
      await act(async () => report(2));
      await view.settle();
      expect(view.reads()).toEqual(["history"]);
      expect(document.querySelector(".hub-history")?.textContent).toContain("Updated chat");

      await click('.hub-slot-header [aria-label="History"]');
      await view.settle();
      expect(view.reads()).toEqual([`conversations/${CHAT}`]);
      expect(view.server.repository.queueView(CHAT, view.server.now())?.items).toHaveLength(1);
    } finally {
      await view.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

const currentChat = '.hub-chat-row[data-current="true"] .hub-chat-open';
const otherChat = '.hub-chat-row[data-current="false"] .hub-chat-open';
const openHistory = () => click('#hub-panel-assistant [aria-label="History"]');
const historyText = () => document.querySelector(".hub-history")?.textContent;
const chatTitle = () => document.querySelector("[data-hub-assistant-slot] .hub-chat-title")?.textContent;

async function reportOtherChat(rows: ReturnType<typeof createRowStore>) {
  const serverId = rows.assistantChanges()?.serverId ?? assert.fail();
  await act(async () => rows.apply([{ model: "assistant", key: "chats", value: { state: "available",
    value: { serverId, change: 5, chats: [{ id: CHAT, change: 4 }, { id: OTHER, change: 5 }] } } }]));
  await settleShell();
}

async function openChatEdit(selector: string) {
  await click(selector);
  await settleShell();
  assert.ok(document.querySelector('[role="dialog"]'), selector);
}

async function confirmChatEdit() {
  const field = document.querySelector<HTMLInputElement>('[aria-label="Chat title"]');
  if (field) await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "Reviewed chat");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click('[role="dialog"] button[type="submit"]');
  await settleShell();
}

it.each(["rename", "clear"] as const)("requires a fresh choice for %s after another window updates an unselected History row", async operation => {
  const rows = createRowStore(), view = await shell(true, servedRows(rows)), { client, writes } = view.server;
  const action = operation === "rename" ? "Rename" : "Delete";
  const edit = (title: string) => openChatEdit(`[aria-label="${action} chat ${title}"]`);
  try {
    await openHistory();
    await view.settle();
    expect(document.querySelector(otherChat)?.textContent).toContain("Other chat");
    const evidence = await editEvidence(client);
    await edit("Other chat");
    const updated = await client.assistantHistoryWrite({ operation: "rename", conversationId: OTHER, ...evidence, title: "Updated chat" });
    assert.ok(updated.state === "saved");
    const before = writes.length;
    await reportOtherChat(rows);
    expect(historyText()).toContain("Updated chat");
    await confirmChatEdit();
    expect(writes.slice(before)).toEqual([{ operation, conversationId: OTHER, ...evidence,
      ...(operation === "rename" ? { title: "Reviewed chat" } : {}) }]);
    expect(await client.assistantConversation(OTHER)).toMatchObject({ title: "Updated chat", revision: updated.revision });
    expect(historyText()).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await edit("Updated chat");
    await confirmChatEdit();
    expect(writes.slice(before + 1)).toMatchObject([{ operation, conversationId: OTHER, expectedRevision: updated.revision }]);
    const stored = view.server.repository.conversation(OTHER, view.server.now());
    if (operation === "rename") {
      expect(stored?.title).toBe("Reviewed chat");
      expect(historyText()).toContain("Reviewed chat");
    } else {
      expect(stored).toBeUndefined();
      expect(historyText()).not.toContain("Updated chat");
    }
  } finally { await view.close(); }
});

it("pins header Rename after selection and preserves a newer saved message through confirmation", async () => {
  const rows = createRowStore(), view = await shell(true, servedRows(rows)), { client, writes } = view.server;
  try {
    await openHistory();
    await click(otherChat);
    await view.settle();
    expect(chatTitle()).toBe("Other chat");
    const evidence = await editEvidence(client);
    await openChatEdit(".hub-chat-title");
    const messageId = randomUUID();
    const saved = await client.assistantHistoryWrite({ operation: "local", conversationId: OTHER, expectedRevision: evidence.expectedRevision, messageId, text: "Saved elsewhere" });
    assert.ok(saved.state === "saved");
    const before = writes.length;
    await reportOtherChat(rows);
    expect(document.querySelector("[data-hub-assistant-slot]")?.textContent).toContain("Saved elsewhere");
    await confirmChatEdit();
    expect(writes.slice(before)).toEqual([{ operation: "rename", conversationId: OTHER, ...evidence, title: "Reviewed chat" }]);
    expect(chatTitle()).toBe("Other chat");
    expect(await client.assistantConversation(OTHER)).toMatchObject({ title: "Other chat", revision: saved.revision, messages: [{ id: messageId }] });
    await openChatEdit(".hub-chat-title");
    await confirmChatEdit();
    expect(chatTitle()).toBe("Reviewed chat");
    expect(await client.assistantConversation(OTHER)).toMatchObject({ title: "Reviewed chat", messages: [{ id: messageId }] });
  } finally { await view.close(); }
});

it("refreshes History when the other window deletes the chat before confirmation", async () => {
  const view = await shell(true), { client, writes } = view.server;
  try {
    await openHistory();
    await openChatEdit('[aria-label="Delete chat Other chat"]');
    const evidence = await editEvidence(client);
    await client.assistantHistoryWrite({ operation: "clear", conversationId: OTHER, ...evidence });
    const before = writes.length;
    await confirmChatEdit();
    expect(writes.slice(before)).toEqual([{ operation: "clear", conversationId: OTHER, ...evidence }]);
    expect(historyText()).toContain(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
    expect(historyText()).not.toContain("Other chat");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(chatTitle()).toBe("Saved chat");
  } finally { await view.close(); }
});

function expectSelectionFailure() {
  expect(historyText()).toContain(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  expect(document.querySelector("[data-hub-assistant-slot][hidden][inert]")).not.toBeNull();
  expect(chatTitle()).toBe("Saved chat");
}

it("keeps History open for a replayed selection receipt and saves again on retry", async () => {
  const view = await shell(true);
  const { client } = view.server;
  try {
    await openHistory();
    await view.settle();
    view.reads();
    const { revision } = await client.assistantConversation(CHAT);
    const write = vi.spyOn(client, "assistantHistoryWrite").mockResolvedValueOnce({ state: "saved", conversationId: CHAT, revision });
    await click(currentChat);
    await view.settle();
    expectSelectionFailure();
    expect(view.reads()).toEqual([]);
    expect((await client.assistantConversation(CHAT)).revision).toBe(revision);

    await click(currentChat);
    await view.settle();
    expect(historyText()).toBeUndefined();
    expect(chatTitle()).toBe("Saved chat");
    expect(write.mock.calls.map(([input]) => input)).toEqual([
      { operation: "select", conversationId: CHAT, expectedRevision: revision },
      { operation: "select", conversationId: CHAT, expectedRevision: revision },
    ]);
    expect((await client.assistantConversation(CHAT)).revision).toBe(revision + 1);
  } finally { await view.close(); }
});

it("keeps the prior chat when another selection is served during transcript readback and lets the operator retry", async () => {
  const rows = createRowStore(), view = await shell(true, servedRows(rows)), { client } = view.server;
  const held = Promise.withResolvers<void>();
  try {
    await openHistory();
    await view.settle();
    view.reads();
    const needs = assistantNeeds.get(), serverId = rows.assistantChanges()?.serverId ?? assert.fail();
    const assistantHistory = client.assistantHistory.bind(client), conversation = client.assistantConversation.bind(client);
    const revision = (await conversation(CHAT)).revision, before = await conversation(OTHER);
    const writes = view.server.writes.length;
    const staleNotice = AssistantRunWatchEventSchema.parse({ id: randomUUID(), conversationId: OTHER, state: "finished", at: view.server.now(), title: "Selection snapshot notice",
      target: { kind: "run", runId: randomUUID(), day: "2026-11-30", section: "logs" } });
    const listRead = vi.spyOn(client, "assistantHistory").mockImplementationOnce(async () => {
      const list = await assistantHistory();
      expect(list.selectedId).toBe(OTHER);
      return { ...list, needsYou: needs + 1, watchEvents: [staleNotice] };
    });
    vi.spyOn(client, "assistantConversation").mockImplementationOnce(async id => {
      expect(id).toBe(OTHER);
      const snapshot = await conversation(id);
      await held.promise;
      return snapshot;
    });
    await click(otherChat);
    await view.settle();
    expect(view.reads()).toEqual([`conversations/${OTHER}`, "history"]);
    expect(assistantNeeds.get()).toBe(needs);
    const chosen = await conversation(OTHER);
    expect(await client.assistantHistoryWrite({ operation: "select", conversationId: CHAT, expectedRevision: revision }))
      .toEqual({ state: "saved", conversationId: CHAT, revision: revision + 1 });
    expect(view.reads()).toEqual([]);
    listRead.mockImplementationOnce(async () => {
      const list = await assistantHistory();
      expect(list.selectedId).toBe(CHAT);
      return { ...list, needsYou: needs + 2 };
    });
    await act(async () => rows.apply([{ model: "assistant", key: "chats", value: { state: "available",
      value: { serverId, change: 6, chats: [{ id: CHAT, change: 6 }, { id: OTHER, change: 5 }] } } }]));
    await view.settle();
    expect(view.reads()).toEqual([`conversations/${CHAT}`, "history"]);
    expect(document.querySelector(".hub-history")).not.toBeNull();
    expect(document.querySelector("[data-hub-assistant-slot][hidden][inert]")).not.toBeNull();
    expect(await conversation(OTHER)).toEqual(chosen);
    expect(assistantNeeds.get()).toBe(needs + 2);

    await act(async () => held.resolve());
    await view.settle();
    expectSelectionFailure();
    expect(assistantNeeds.get()).toBe(needs + 2);
    expect(document.body.textContent).not.toContain(staleNotice.title);
    expect((await assistantHistory()).selectedId).toBe(CHAT);

    await click(otherChat);
    await view.settle();
    expect(historyText()).toBeUndefined();
    expect(chatTitle()).toBe("Other chat");
    expect((await assistantHistory()).selectedId).toBe(OTHER);
    expect((await conversation(OTHER)).revision).toBe(chosen.revision + 1);
    expect(view.server.writes.slice(writes)).toEqual([
      { operation: "select", conversationId: OTHER, expectedRevision: before.revision },
      { operation: "select", conversationId: CHAT, expectedRevision: revision },
      { operation: "select", conversationId: OTHER, expectedRevision: chosen.revision },
    ]);
  } finally {
    await act(async () => held.resolve());
    await view.close();
    assistantNeeds.reportProposals(0);
  }
});
