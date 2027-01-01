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
import { ChatGptAccountContext, PREVIEW_CHATGPT_ACCOUNT, type ChatGptAccountPort } from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { AssistantHistoryOperationSchema } from "../../../../src/models/dashboard/assistant.js";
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

async function seedChats(server: ReturnType<typeof assistantHistoryServer>) {
  for (const [conversationId, title] of [[OTHER, "Other chat"], [CHAT, "Saved chat"]] as const) {
    await server.client.assistantHistoryWrite({ operation: "create", conversationId, title });
  }
  const list = await server.client.assistantHistory();
  const revision = list.chats.find(chat => chat.id === CHAT)?.revision ?? assert.fail();
  await server.client.assistantHistoryWrite({ operation: "select", conversationId: CHAT, expectedRevision: revision });
}

async function shell(openAtOnce: boolean, commands?: DashboardCommandBinding, options: { empty?: boolean; account?: ChatGptAccountPort } = {}) {
  const server = assistantHistoryServer(), { app } = createFixtureBff();
  if (!options.empty) await seedChats(server);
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
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
  const children = createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false, commands })));
  const account = createElement(ChatGptAccountContext.Provider, { value: options.account ?? PREVIEW_CHATGPT_ACCOUNT }, children);
  await act(async () => root.render(createElement(DashboardClientProvider, { client, children: account })));
  if (openAtOnce) await act(async () => assistantOpen.set(true));
  opened.resolve();
  await settle();
  const reads = () => {
    const read = paths.filter(path => path === "history" || path.startsWith("conversations/")).sort();
    paths = [];
    return read;
  };
  const created = () => server.repository.list(server.now()).selectedId ?? assert.fail();
  return { reads, created, all: () => [...paths], settle, close: async () => {
    await act(async () => root.unmount());
    host.remove();
    server.close();
  } };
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


it("leases account refresh for a visible New chat panel with no saved selection", async () => {
  let consumers = 0;
  const account: ChatGptAccountPort = { ...PREVIEW_CHATGPT_ACCOUNT, mode: "live",
    subscribeForeground: () => {
      consumers++;
      return () => { consumers--; };
    },
  };
  const view = await shell(false, undefined, { empty: true, account });
  try {
    assert.equal(consumers, 0);
    assert.deepEqual(view.reads(), ["history"]);
    await act(async () => assistantOpen.set(true));
    await view.settle();
    assert.match(document.querySelector('#hub-panel-assistant .hub-chat-title')?.textContent ?? "", /New chat/u);
    assert.equal(consumers, 1);
    const history = document.querySelector<HTMLButtonElement>('#hub-panel-assistant [aria-label="History"]');
    assert.ok(history);
    await act(async () => history.click());
    assert.ok(document.querySelector(".hub-history"));
    assert.equal(consumers, 0);
  } finally { await view.close(); }
});
