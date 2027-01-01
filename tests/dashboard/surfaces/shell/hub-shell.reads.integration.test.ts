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
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, AssistantHistoryOperationSchema } from "../../../../src/models/dashboard/assistant.js";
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

function servedRows(): DashboardCommandBinding {
  const rows = createRowStore(), { binding } = commandBindingFixture();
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
  const children = createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false, commands })));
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

it.each([
  ["Back", '.hub-slot-header [aria-label="History"]', "Saved chat"],
  ["Close", '.hub-slot-header [aria-label="Close assistant"]', undefined],
  ["a newer choice", '.hub-chat-row[data-current="true"] .hub-chat-open', "Saved chat"],
])("sends one pending selection and ignores its late completion after %s", async (_, leave, left) => {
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
    await click(leave);
    await view.settle();
    expect(assistantOpen.get()).toBe(left !== undefined);
    expect(shown()).toBe(left);
    await act(async () => assistantOpen.set(true));
    await view.settle();
    expect(shown()).toBe("Saved chat");
    view.reads();
    await release();
    await view.settle();
    expect(view.reads()).toEqual([]);
    expect(shown()).toBe("Saved chat");
  } finally {
    await release();
    await view.close();
  }
});

it("pauses conversation polling in Chat History and keeps the visible history list current", async () => {
  vi.useFakeTimers();
  const rows = createRowStore(), { binding } = commandBindingFixture(), serverId = randomUUID();
  const commands: DashboardCommandBinding = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  const report = (other: number) => rows.apply([{ model: "assistant", key: "chats", value: { state: "available",
    value: { serverId, change: other, chats: [{ id: CHAT, change: 1 }, { id: OTHER, change: other }] } } }]);
  report(1);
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
        operation: "rename", conversationId: OTHER, expectedRevision: other.revision, title: "Updated chat",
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
