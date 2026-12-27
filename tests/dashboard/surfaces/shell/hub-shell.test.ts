// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useContext, useState } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { AssistantLauncher } from "../../../../src/dashboard/surfaces/shell/assistant-launcher.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { AssistantPanel } from "../../../../src/dashboard/surfaces/shell/assistant-panel.js";
import { useAssistantController } from "../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js";
import { assistantActivity, AssistantAttentionContext, assistantOpen, type AssistantAttention } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import type { HubChat, HubChatsPort } from "../../../../src/dashboard/surfaces/shell/hub-shell-model.js";
import { MeasurementFreeResizeObserver } from "../../../support/helpers/settings-storage-doctor-fixtures.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { ChatGptAccountContext, createPreviewChatGptAccountPort } from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ASSISTANT_DEFAULT_MODEL, type AssistantHistoryWire } from "../../../../src/models/dashboard/assistant.js";
import { PersonPreferencesContext } from "../../../../src/dashboard/lib/person-preferences.js";
import { createPersonPreferences } from "../../../../src/dashboard/state/person-preferences-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const withAsk = (shell: ReturnType<typeof createElement>, priorityNotifications = 0) =>
  createElement(TooltipProvider, null,
    createElement(ToastProvider, null, shell, createElement(AssistantLauncher, { priorityNotifications })));

it("keeps the served assistant closed until requested and preserves its close and reopen controls", async () => {
  const { app } = createFixtureBff();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, {
      settingsOpen: false, onOpenSettings: () => {},
    })) })));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const launcher = host.querySelector<HTMLButtonElement>('[aria-label="Assistant"]');
    assert.ok(launcher);
    let panel = host.querySelector<HTMLElement>("#hub-shell-assistant"); assert.ok(panel);
    assert.equal(panel.hidden, true); assert.equal(panel.hasAttribute("inert"), true);
    assert.equal(launcher.getAttribute("aria-expanded"), "false");
    await act(async () => launcher.focus());
    await act(async () => launcher.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    panel = host.querySelector<HTMLElement>("#hub-shell-assistant"); assert.ok(panel);
    assert.equal(panel.hidden, false); assert.equal(launcher.getAttribute("aria-expanded"), "true");
    const accountAction = panel.querySelector<HTMLButtonElement>('.hub-composer-wrap > [data-notice][role="alert"] button');
    assert.ok(accountAction);
    assert.equal(accountAction.textContent, "Sign in");
    assert.ok(document.activeElement === accountAction);
    await act(async () => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(panel.hidden, true); assert.equal(document.activeElement === launcher, true);
    await act(async () => launcher.click());
    assert.equal(panel.hidden, false);
    assert.equal(document.activeElement?.textContent, "Sign in");
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Close assistant"]')?.click());
    assert.ok(document.activeElement === launcher);
    assert.ok(panel.contains(accountAction));
    accountAction.disabled = true;
    await act(async () => launcher.click());
    assert.equal(document.activeElement?.getAttribute("aria-label"), "History");
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Close assistant"]')?.click());
    assert.ok(document.activeElement === launcher);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps unread priority counts local to each mounted workspace and its replacement", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (profileId: string, priorityNotifications: number) => root.render(createElement(TooltipProvider, null,
    createElement(AssistantLauncher, { key: profileId, profileId, priorityNotifications }),
    createElement(AssistantLauncher, { key: "other", profileId: "other", priorityNotifications: 1 })));
  const labels = () => Array.from(host.querySelectorAll("[data-assistant-launcher]"), button => button.getAttribute("aria-label"));
  try {
    await act(async () => render("first", 2));
    assert.deepEqual(labels(), ["Assistant, 2 needs you", "Assistant, 1 needs you"]);
    assert.ok(host.querySelector('[data-assistant-launcher] [data-state="needs-you"]'));
    await act(async () => render("replacement", 0));
    assert.deepEqual(labels(), ["Assistant", "Assistant, 1 needs you"]);
    assert.equal(host.querySelector("[data-assistant-launcher]")?.querySelector("[data-state]") === null, true);
  } finally { await act(async () => root.unmount()); }
});

it("combines inbox and served attention only for the current history session, even while its replacement fails", async () => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const read = transport.assistantHistory?.bind(transport);
  assert.ok(read);
  const pending = Promise.withResolvers<AssistantHistoryWire>();
  const replacement = vi.fn(() => pending.promise);
  const first = { ...transport, assistantHistory: async () => ({ ...await read(), needsYou: 1 }) };
  const second = { ...transport, assistantHistory: replacement };
  const host = document.createElement("div"), root = createRoot(host);
  function AttentionKeys() {
    const store = useContext(AssistantAttentionContext)?.[0];
    return createElement("output", null, store && Reflect.ownKeys(store).map(String).sort().join(","));
  }
  function Workspace({ client, priority }: { client: typeof transport; priority: number }) {
    const attention = useState<AssistantAttention>();
    return createElement(AssistantAttentionContext.Provider, { value: attention },
      createElement(AttentionKeys),
      createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, { settingsOpen: false }), priority) }));
  }
  const render = (client: typeof transport, priority: number) => act(async () => root.render(createElement(Workspace, { client, priority })));
  const label = () => host.querySelector("[data-assistant-launcher]")?.getAttribute("aria-label");
  try {
    await render(second, 0);
    await vi.waitFor(() => assert.equal(replacement.mock.calls.length, 1));
    assert.equal(label(), "Assistant");
    await render(first, 2);
    await vi.waitFor(() => assert.equal(label(), "Assistant, 3 needs you"));
    assert.equal(host.querySelector("output")?.textContent, "needsYou,subscribe");
    await render(first, 0);
    assert.equal(label(), "Assistant, 1 needs you");
    await render(second, 2);
    await vi.waitFor(() => assert.equal(replacement.mock.calls.length, 2));
    assert.equal(host.querySelector("output")?.textContent, "");
    assert.equal(label(), "Assistant, 2 needs you");
    await act(async () => { pending.reject(new Error("History unavailable")); });
    assert.equal(label(), "Assistant, 2 needs you");
    await render(second, 0);
    assert.equal(label(), "Assistant");
    assert.equal(host.querySelector("[data-assistant-launcher] [data-state]") === null, true);
  } finally { await act(async () => root.unmount()); }
});

it("opens the assistant with the saved shortcut and stops opening it after removal", async () => {
  const { app } = createFixtureBff();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  assistantOpen.set(false);
  const preferences = createPersonPreferences("preview");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = (key: string) => act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
  });
  const expanded = () => host.querySelector("[data-assistant-launcher]")?.getAttribute("aria-expanded");
  try {
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: preferences },
      createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, {
        settingsOpen: false,
      })) }))));
    await press("j");
    assert.equal(expanded(), "true");
    await press("j");
    await act(async () => assert.equal(await preferences.change({ "preferences.shortcuts.bindings.assistant": { set: ["Meta+o"] } }), true));
    await press("j");
    assert.equal(expanded(), "false");
    await press("o");
    assert.equal(expanded(), "true");
    await press("o");
    await act(async () => assert.equal(await preferences.change({ "preferences.shortcuts.bindings.assistant": { set: [] } }), true));
    await press("o");
    assert.equal(expanded(), "false");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("returns focus to the button when the shortcut closes the panel, and leaves focus that is outside it", async () => {
  const { app } = createFixtureBff();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  assistantOpen.set(false);
  const host = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("input"));
  const root = createRoot(host);
  const press = () => act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true }));
  });
  const panel = () => {
    const found = host.querySelector<HTMLElement>("#hub-shell-assistant");
    assert.ok(found);
    return found;
  };
  try {
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: createPersonPreferences("preview") },
      createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, { settingsOpen: false })) }))));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    await press();
    assert.equal(panel().contains(document.activeElement), true);
    await press();
    assert.equal(panel().hidden, true);
    assert.equal(document.activeElement === host.querySelector("[data-assistant-launcher]"), true);
    await press();
    await act(async () => outside.focus());
    await press();
    assert.equal(panel().hidden, true);
    assert.equal(document.activeElement === outside, true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    outside.remove();
  }
});

it("reads the chat history and model preference at load, the history once more on opening, and the model catalog only then", async () => {
  const { app } = createFixtureBff();
  const paths: string[] = [];
  assistantOpen.set(false);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(`${init?.method ?? "GET"} ${path}`);
    return path === "/api/v1/assistant/models" ? Response.json({ models: [{ slug: ASSISTANT_DEFAULT_MODEL, displayName: "Sol" }] }) : app.request(url, init);
  } });
  const seed = client.assistantHistoryWrite?.bind(client); assert.ok(seed);
  await seed({ operation: "create", conversationId: "00000000-0000-4000-8000-0000000000c1", title: "Earlier chat" });
  paths.splice(0);
  const preview = createPreviewChatGptAccountPort(); await preview.signIn({ usePlan: true });
  const count = (request: string) => paths.filter(path => path === request).length;
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  try {
    const shell = createElement(HubShell, { settingsOpen: false });
    const account = { ...preview, mode: "live" as const };
    const render = (priorityNotifications: number) => root.render(createElement(ChatGptAccountContext.Provider, { value: account,
      children: createElement(DashboardClientProvider, { client, children: withAsk(shell, priorityNotifications) }) }));
    await act(async () => render(0));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    assert.deepEqual([count("GET /api/v1/assistant/history"), count("GET /api/v1/assistant/model-preference"), count("GET /api/v1/assistant/models")], [1, 1, 0]);
    const launcher = host.querySelector<HTMLButtonElement>('[aria-label="Assistant"]');
    assert.ok(launcher);
    await act(async () => launcher.focus());
    await act(async () => launcher.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const composer = host.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    assert.ok(composer);
    assert.equal(composer.disabled, false);
    assert.ok(document.activeElement === composer);
    await act(async () => launcher.focus());
    await act(async () => render(1));
    assert.equal(launcher.getAttribute("aria-label"), "Assistant, 1 needs you");
    assert.ok(document.activeElement === launcher);
    await act(async () => render(0));
    assert.equal(launcher.getAttribute("aria-label"), "Assistant");
    assert.deepEqual([count("GET /api/v1/assistant/history"), count("GET /api/v1/assistant/model-preference"), count("GET /api/v1/assistant/models")], [2, 1, 1]);
    const choose = async (selector: string) => {
      const control = host.querySelector<HTMLButtonElement>(selector);
      assert.ok(control, selector);
      await act(async () => {
        control.focus();
        control.click();
      });
    };
    await choose('[aria-label="History"]');
    await choose('.hub-chat-open');
    assert.ok(document.activeElement === composer, "selecting the existing chat restores the composer");
    await choose('[aria-label="New chat"]');
    const next = host.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    assert.ok(next && next !== composer);
    assert.ok(document.activeElement === next, "creating a chat focuses its composer");
    await choose('[aria-label="History"]');
    const previous = [...host.querySelectorAll<HTMLButtonElement>('.hub-chat-open')].find(button => button.textContent?.includes("Earlier chat"));
    assert.ok(previous);
    await act(async () => {
      previous.focus();
      previous.click();
    });
    assert.ok(document.activeElement === host.querySelector('textarea[name="message"]'), "selecting another chat focuses its composer");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("announces rename and delete only after the chat port acknowledges them and keeps the chat and its session on a failure", async () => {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const { app } = createFixtureBff();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  let chats: readonly HubChat[] = [{ id: "kept", title: "Kept chat", minutes: 0, group: "Today" }, { id: "other", title: "Other chat", minutes: 0, group: "Today" }];
  const held: { settle: () => void; fail: (error: Error) => void; done: Promise<void> }[] = [];
  const hold = (apply: () => void) => {
    const deferred = Promise.withResolvers<void>();
    held.push({ settle: () => { apply(); deferred.resolve(); }, fail: deferred.reject, done: deferred.promise.catch(() => {}) });
    return deferred.promise;
  };
  const port: HubChatsPort = { source: "local", read: () => chats, async create() { throw new Error("unused"); },
    rename: (id, title) => hold(() => { chats = chats.map(chat => chat.id === id ? { ...chat, title } : chat); }),
    remove: id => hold(() => { chats = chats.filter(chat => chat.id !== id); }) };
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const status = () => host.querySelector('span.sr-only[role="status"]')?.textContent ?? "";
  const button = (label: string) => { const found = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`); assert.ok(found, label); return found; };
  const submit = () => { const found = document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]'); assert.ok(found); return found; };
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, {
      chatsPort: port, settingsOpen: false,
    })) })));
    await act(async () => button("History").click());
    assert.equal(document.activeElement === host.querySelector('.hub-slot-title'), true, "opening History keeps the focus in the panel");
    await act(async () => button("Delete chat Kept chat").click());
    await act(async () => submit().click());
    assert.equal(status(), "", "no success before the acknowledgment");
    assert.equal(submit().disabled, true);
    await act(async () => { held[0]?.fail(new Error("Chat history could not be saved.")); await held[0]?.done; });
    assert.equal(status(), ""); assert.ok(host.querySelector('[aria-label="Delete chat Kept chat"]'), "the chat stays listed");
    assert.equal(host.querySelector('[role="alert"]')?.textContent, "Chat history could not be saved.");
    await act(async () => button("Rename chat Kept chat").click());
    const field = document.querySelector<HTMLInputElement>('[aria-label="Chat title"]'); assert.ok(field);
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "Renamed chat"); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => submit().click());
    assert.equal(status(), "");
    await act(async () => { held[1]?.settle(); await held[1]?.done; });
    assert.equal(status(), "Chat renamed."); assert.ok(host.querySelector('[aria-label="Rename chat Renamed chat"]'));
    await act(async () => button("Delete chat Other chat").click());
    await act(async () => submit().click());
    await act(async () => { held[2]?.settle(); await held[2]?.done; });
    assert.equal(status(), "Chat deleted."); assert.equal(host.querySelector('[aria-label="Delete chat Other chat"]') === null, true);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

const session = () => ({ initial: () => ({ id: "chat", title: "New chat", files: [] }) });
const panelClient = { async assistantRespond(): Promise<never> { throw new Error("unexpected send"); } };

function Panel({ port, state }: { port: ReturnType<typeof session>; state: "waiting" | "idle" | "failed" }) {
  const served = useAssistantController(panelClient, "profile", { shellMounted: false, readModels: false });
  return createElement(AssistantPanel, { conversationPort: port, served: {
    ...served, state: { ...served.state, turn: { state, requestId: 1, prompt: "Question" } },
  } });
}

it("clears the launcher on panel removal and never settles a previous workspace's turn", async () => {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  vi.useFakeTimers();
  const host = document.createElement("div"), root = createRoot(host);
  const first = session(), next = session();
  const show = (panel: React.ReactElement | null, priorityNotifications = 1) => act(async () => {
    root.render(createElement(TooltipProvider, null, panel, createElement(AssistantLauncher, { priorityNotifications })));
  });
  const mark = () => host.querySelector("[data-assistant-launcher] [data-state]")?.getAttribute("data-state");
  try {
    await show(createElement(Panel, { port: first, state: "waiting" }));
    assert.equal(mark(), "thinking");
    await show(null);
    assert.equal(mark(), "needs-you");
    await show(createElement(Panel, { port: first, state: "waiting" }));
    await show(createElement(Panel, { port: next, state: "idle" }), 0);
    assert.equal(mark(), undefined);
    await show(createElement(Panel, { port: next, state: "waiting" }));
    await show(createElement(Panel, { port: next, state: "failed" }));
    assert.equal(mark(), "error");
    await act(async () => { vi.advanceTimersByTime(2399); });
    assert.equal(mark(), "error");
    await act(async () => { vi.advanceTimersByTime(1); });
    assert.equal(mark(), "needs-you");
    await show(createElement(Panel, { port: next, state: "waiting" }));
    await show(createElement(Panel, { port: next, state: "idle" }));
    assert.equal(mark(), "done");
    await show(null, 2);
    assert.equal(mark(), "needs-you");
    assert.equal(host.querySelector("[data-assistant-launcher]")?.getAttribute("aria-label"), "Assistant, 2 needs you");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("shows launcher activity during a turn and briefly after settlement", () => {
  vi.useFakeTimers();
  const report = assistantActivity.createReporter(), port = session();
  let release = report(port, "waiting");
  try {
    assert.equal(assistantActivity.get(), "thinking");
    release();
    release = report(port, "confirming");
    assert.equal(assistantActivity.get(), "working");
    release();
    release = report(port, "settled");
    assert.equal(assistantActivity.get(), "done");
    vi.advanceTimersByTime(2399);
    assert.equal(assistantActivity.get(), "done");
    vi.advanceTimersByTime(1);
    assert.equal(assistantActivity.get(), undefined);
  } finally {
    release();
    vi.useRealTimers();
  }
});

it("ignores an old panel's cleanup and timeout after a replacement starts waiting", () => {
  vi.useFakeTimers();
  const report = assistantActivity.createReporter(), port = session();
  report(port, "waiting")();
  const release = report(port, "settled");
  assert.equal(assistantActivity.get(), "done");
  const close = assistantActivity.createReporter()(session(), "waiting");
  try {
    release();
    assert.equal(assistantActivity.get(), "thinking");
    vi.advanceTimersByTime(2400);
    assert.equal(assistantActivity.get(), "thinking");
  } finally {
    close();
    vi.useRealTimers();
  }
});
