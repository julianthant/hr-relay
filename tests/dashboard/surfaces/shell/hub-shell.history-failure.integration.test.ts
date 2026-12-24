// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { AssistantHistoryOperationSchema } from "../../../../src/models/dashboard/assistant.js";
import { assistantHistoryServer } from "../../../support/helpers/dashboard/assistant-history-server.js";
import { loadLazyPages } from "../../../support/helpers/dashboard/lazy-pages.js";
import { MeasurementFreeResizeObserver } from "../../../support/helpers/settings-storage-doctor-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const CHAT = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  sessionStorage.clear();
});
afterEach(() => {
  assistantOpen.set(false);
  vi.unstubAllGlobals();
});

async function shell(downAtStart: boolean, openAtOnce = true) {
  await loadLazyPages();
  const server = assistantHistoryServer(), { app } = createFixtureBff();
  await server.client.assistantHistoryWrite({ operation: "create", conversationId: CHAT, title: "Saved chat" });
  const state = { down: downAtStart };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname, reads = (init?.method ?? "GET") === "GET";
    if (path === "/api/v1/assistant/history" && reads) return state.down ? new Response("down", { status: 503 }) : Response.json(await server.client.assistantHistory());
    if (path === "/api/v1/assistant/history") {
      assert.ok(typeof init?.body === "string");
      return Response.json(await server.client.assistantHistoryWrite(AssistantHistoryOperationSchema.parse(JSON.parse(init.body))));
    }
    if (path.startsWith("/api/v1/assistant/conversations/")) return Response.json(await server.client.assistantConversation(path.split("/").at(-1)!));
    return app.request(url, init);
  } });
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  const children = createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, { settingsOpen: false })));
  await act(async () => root.render(createElement(DashboardClientProvider, { client, children })));
  if (openAtOnce) await act(async () => assistantOpen.set(true));
  await settle();
  await settle();
  const press = async (name: string) => {
    const button = [...host.querySelectorAll<HTMLButtonElement>("#hub-shell-assistant button")]
      .find(item => !item.closest("[hidden]") && [item.getAttribute("aria-label"), item.textContent].includes(name));
    assert.ok(button, name);
    await act(async () => button.click());
    await settle();
  };
  return { host, state, press, settle, composer: () => host.querySelector<HTMLTextAreaElement>('textarea[name="message"]'),
    rows: () => [...host.querySelectorAll(".hub-chat-open strong")].map(row => row.textContent),
    close: async () => {
      await act(async () => root.unmount());
      host.remove();
      server.close();
    } };
}

const assertNoList = (host: HTMLElement) => {
  const list = host.querySelector(".hub-history");
  assert.match(list?.textContent ?? "", /Could not load chats/u);
  assert.equal(list?.querySelectorAll(".hub-chat-row").length, 0);
  assert.equal(list?.querySelectorAll('[aria-label="Search chats"]').length, 0);
  assert.ok(list?.querySelector('input[type="radio"][value="activity"]'), "Activity stays reachable");
};

it("shows no list when the first read fails, and the list after Retry", async () => {
  const view = await shell(true);
  try {
    await view.press("History");
    assertNoList(view.host);
    view.state.down = false;
    await view.press("Retry");
    await view.settle();
    assert.deepEqual(view.rows(), ["Saved chat"]);
    assert.ok(view.host.querySelector('[aria-label="Search chats"]'));
  } finally { await view.close(); }
});

it("hides the rows it already had when a later read fails, and keeps the open chat and its typed text", async () => {
  const view = await shell(false);
  try {
    const field = view.composer();
    assert.ok(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "Half a question");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await view.press("History");
    assert.deepEqual(view.rows(), ["Saved chat"]);
    view.state.down = true;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await view.settle();
    assertNoList(view.host);
    await view.press("Retry");
    assertNoList(view.host);
    view.state.down = false;
    await view.press("Retry");
    assert.deepEqual(view.rows(), ["Saved chat"]);
    assert.equal(view.composer() === field, true);
    assert.equal(field.value, "Half a question");
  } finally { await view.close(); }
});

function measureTranscript() {
  const size = (shown: number) => function (this: Element) { return this.closest("[hidden]") ? 0 : shown; };
  const heights = [vi.spyOn(Element.prototype, "scrollHeight", "get"), vi.spyOn(Element.prototype, "clientHeight", "get")] as const;
  heights[0].mockImplementation(size(500));
  heights[1].mockImplementation(size(200));
  return () => heights.forEach(spy => spy.mockRestore());
}

it("opens a chat that loaded while closed at its latest message, and keeps a reading position when reopened", async () => {
  const restore = measureTranscript();
  const view = await shell(false, false);
  try {
    const transcript = view.host.querySelector<HTMLElement>(".hub-transcript");
    assert.ok(transcript, "the chat is ready before it is opened");
    assert.equal(transcript.scrollTop, 0);
    await act(async () => assistantOpen.set(true));
    assert.equal(transcript.scrollTop, 500);
    await act(async () => {
      transcript.scrollTop = 40;
      transcript.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await act(async () => assistantOpen.set(false));
    await act(async () => assistantOpen.set(true));
    assert.equal(transcript.scrollTop, 40);
  } finally {
    await view.close();
    restore();
  }
});
