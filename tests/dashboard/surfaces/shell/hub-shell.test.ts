// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { shortcutPlatforms } from "../../../support/fixtures/dashboard/shortcut-platforms.js";
import { it, vi } from "vitest";
import { AssistantLauncher } from "../../../../src/dashboard/surfaces/shell/assistant-launcher.js";
import { AssistantPanel } from "../../../../src/dashboard/surfaces/shell/assistant-panel.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { assistantActivity, assistantNeeds, assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import type { HubChat, HubChatsPort } from "../../../../src/dashboard/surfaces/shell/hub-shell-model.js";
import { MeasurementFreeResizeObserver } from "../../../support/helpers/settings-storage-doctor-fixtures.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createDashboardClient, type AssistantQueries } from "../../../../src/dashboard/client/index.js";
import { useAssistantController } from "../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js";
import type { AssistantTurn } from "../../../../src/dashboard/surfaces/assistant/assistant-model.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { ChatGptAccountContext, createPreviewChatGptAccountPort } from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ASSISTANT_DEFAULT_MODEL } from "../../../../src/models/dashboard/assistant.js";
import { PersonPreferencesContext } from "../../../../src/dashboard/lib/person-preferences.js";
import { createPersonPreferences } from "../../../../src/dashboard/state/person-preferences-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

function shellClient() {
  const { app } = createFixtureBff();
  return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
}

const withAsk = (shell: ReturnType<typeof createElement>) => createElement(TooltipProvider, null, createElement(ToastProvider, null, shell, createElement(AssistantLauncher)));

it("keeps the served assistant closed until requested and preserves its close and reopen controls", async () => {
  const client = shellClient();
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, {
      settingsOpen: false, onOpenSettings: () => {},
    })) })));
    await act(async () => vi.dynamicImportSettled());
    const launcher = host.querySelector<HTMLButtonElement>('[aria-label="Assistant"]');
    assert.ok(launcher);
    let panel = host.querySelector<HTMLElement>("#hub-shell-assistant"); assert.ok(panel);
    assert.equal(panel.hidden, true); assert.equal(panel.hasAttribute("inert"), true);
    assert.equal(launcher.getAttribute("aria-expanded"), "false");
    await act(async () => launcher.focus());
    await act(async () => launcher.click());
    assert.ok(host.querySelector("#hub-shell-assistant")?.contains(document.activeElement));
    await act(async () => vi.dynamicImportSettled());
    panel = host.querySelector<HTMLElement>("#hub-shell-assistant"); assert.ok(panel);
    assert.equal(panel.hidden, false); assert.equal(launcher.getAttribute("aria-expanded"), "true");
    assert.equal(document.activeElement?.textContent, "Sign in");
    await act(async () => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.equal(panel.hidden, true); assert.equal(document.activeElement === launcher, true);
    await act(async () => launcher.click());
    assert.equal(panel.hidden, false);
    assert.equal(document.activeElement?.textContent, "Sign in");
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Close assistant"]')?.click());
    assert.ok(document.activeElement === launcher);
    const accountAction = panel.querySelector<HTMLButtonElement>('.hub-panel-content > [role="alert"] button');
    assert.ok(accountAction);
    accountAction.disabled = true;
    await act(async () => launcher.click());
    assert.equal(document.activeElement?.getAttribute("aria-label"), "History");
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Close assistant"]')?.click());
    assert.ok(document.activeElement === launcher);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("displays the total from unread priority notifications and open assistant proposals", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(AssistantLauncher))));
    const launcher = host.querySelector("button");
    assert.ok(launcher);
    assert.equal(launcher.getAttribute("aria-label"), "Assistant");
    await act(async () => {
      assistantNeeds.report(2);
      assistantNeeds.reportProposals(1);
    });
    assert.equal(launcher.getAttribute("aria-label"), "Assistant, 3 needs you");
    await act(async () => assistantNeeds.report(0));
    assert.equal(launcher.getAttribute("aria-label"), "Assistant, 1 needs you");
  } finally {
    await act(async () => root.unmount());
    assistantNeeds.report(0);
    assistantNeeds.reportProposals(0);
  }
});

it("opens the assistant with the saved shortcut and stops opening it after removal", async () => {
  const client = shellClient();
  assistantOpen.set(false);
  const preferences = createPersonPreferences("preview");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = (key: string) => act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
  });
  const expanded = () => host.querySelector("[data-assistant-launcher]")?.getAttribute("aria-expanded");
  const added = vi.spyOn(window, "addEventListener");
  const removed = vi.spyOn(window, "removeEventListener");
  const resizeListeners = () => added.mock.calls.filter(([type]) => type === "resize").map(([, listener]) => listener);
  try {
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: preferences },
      createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, { settingsOpen: false })) }))));
    assert.deepEqual(resizeListeners(), []);
    await press("j");
    assert.equal(expanded(), "true");
    const panel = host.querySelector<HTMLElement>("#hub-shell-assistant");
    assert.ok(panel);
    assert.equal(panel.hidden, false);
    const whileOpening = resizeListeners();
    assert.equal(whileOpening.length, 1);
    window.dispatchEvent(new Event("resize"));
    assert.deepEqual([panel.style.left, panel.style.top, panel.style.right, panel.style.bottom], ["", "", "", ""]);
    await press("j");
    assert.equal(panel.hidden, true);
    assert.deepEqual(removed.mock.calls.filter(([type]) => type === "resize").map(([, listener]) => listener), whileOpening);
    assert.equal(document.documentElement.style.getPropertyValue("--logs-top"), "");
    await act(async () => assert.equal(await preferences.change({ "preferences.shortcuts.bindings.assistant": { set: ["Meta+o"] } }), true));
    await press("j");
    assert.equal(expanded(), "false");
    await press("o");
    assert.equal(expanded(), "true");
    await press("o");
    await act(async () => assert.equal(await preferences.change({ "preferences.shortcuts.bindings.assistant": { set: [] } }), true));
    await press("o");
    assert.equal(expanded(), "false");
  } finally {
    added.mockRestore();
    removed.mockRestore();
    await act(async () => root.unmount());
    host.remove();
  }
});

it("returns focus to the button when the shortcut closes the panel, and leaves focus that is outside it", async () => {
  const client = shellClient();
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
    await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: { ...preview, mode: "live" as const },
      children: createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, { settingsOpen: false })) }) })));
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
    await act(async () => assistantNeeds.report(1));
    assert.ok(document.activeElement === launcher);
    await act(async () => assistantNeeds.report(0));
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
    await vi.waitFor(() => assert.ok(document.activeElement === composer, "selecting the existing chat restores the composer"));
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
    await vi.waitFor(() => {
      assert.equal(host.querySelector(".hub-chat-title")?.textContent, "Earlier chat");
      assert.ok(document.activeElement === host.querySelector('textarea[name="message"]'), "selecting another chat focuses its composer");
    });
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("announces rename and delete only after the chat port acknowledges them and keeps the chat and its session on a failure", async () => {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const client = shellClient();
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
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, { chatsPort: port, settingsOpen: false })) })));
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

it("shows launcher activity during a turn and briefly after settlement", () => {
  vi.useFakeTimers();
  try {
    assistantActivity.report("waiting", undefined);
    assert.equal(assistantActivity.get(), "thinking");
    assistantActivity.report("confirming", "waiting");
    assert.equal(assistantActivity.get(), "working");
    assistantActivity.report("settled", "confirming");
    assert.equal(assistantActivity.get(), "done");
    vi.advanceTimersByTime(2400);
    assert.equal(assistantActivity.get(), undefined);

    const leaveWaiting = assistantActivity.report("waiting", undefined);
    assistantActivity.report("settled", undefined);
    assert.equal(assistantActivity.get(), undefined, "another chat's idle report is not a completion");
    const leaveDone = assistantActivity.report("settled", "waiting");
    leaveWaiting();
    assert.equal(assistantActivity.get(), "done", "a stale release keeps the newer mark");
    vi.advanceTimersByTime(1200);
    const leaveFailed = assistantActivity.report("failed", "waiting");
    leaveDone();
    vi.advanceTimersByTime(1200);
    assert.equal(assistantActivity.get(), "error", "the replaced timer and release leave the newer mark");
    leaveFailed();
    assert.equal(assistantActivity.get(), undefined);
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    assistantActivity.report("settled", undefined);
    vi.useRealTimers();
  }
});

it.each(shortcutPlatforms)("dispatches the default and saved assistant keys on $platform", async ({ platform, modifier, assistant }) => {
  const system = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const client = shellClient();
  const preferences = createPersonPreferences("preview");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = async (key: string, extra: KeyboardEventInit = {}, target: HTMLElement = document.body) => {
    const event = new KeyboardEvent("keydown", { key, ...modifier, ...extra, bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  assistantOpen.set(false);
  try {
    await act(async () => root.render(createElement(PersonPreferencesContext.Provider, { value: preferences },
      createElement(DashboardClientProvider, { client, children: withAsk(createElement(HubShell, { settingsOpen: false })) }))));
    if (platform === "Win32") assert.equal(await press("j"), false);
    assert.equal(await press(assistant), true);
    assert.equal(host.querySelector("#hub-shell-assistant")?.hasAttribute("hidden"), false);
    assert.equal(await press(assistant), true);
    const keys = ["Meta+b", "Ctrl+Alt+b", "Ctrl+z", "Ctrl+w"];
    await act(async () => assert.equal(await preferences.change({ "preferences.shortcuts.bindings.assistant": { set: keys } }), true));
    if (platform === "Win32") {
      assert.equal(await press("b", { altKey: true }), false);
      assert.equal(await press("w"), false);
      assert.equal(await press("z", {}, host.appendChild(document.createElement("input"))), false);
    }
    assert.equal(await press("b"), true);
    assert.equal(host.querySelector("#hub-shell-assistant")?.hasAttribute("hidden"), false);
    assert.deepEqual(preferences.snapshot().value.shortcuts.bindings.assistant, keys);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    assistantOpen.set(false);
    system.mockRestore();
  }
});

it("keeps the launcher mark with the chat panel that reported the turn", async () => {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  vi.useFakeTimers();
  const client: AssistantQueries = { async assistantRespond() { throw new Error("unexpected send"); } };
  const toast = () => "toast";
  function Harness({ chat, turn, shown }: { chat: string; turn: AssistantTurn; shown: boolean }) {
    const served = useAssistantController(client, "profile", { shellMounted: false, toast });
    return createElement(AssistantPanel, {
      key: chat, controls: { shown }, conversationPort: { initial: () => ({ id: chat, title: chat, files: [] }) },
      served: { ...served, state: { ...served.state, turn } },
    });
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const mark = () => {
    const icon = host.querySelector("[data-assistant-launcher] svg");
    assert.ok(icon, "the launcher shows an icon");
    return icon.getAttribute("data-state") ?? "idle";
  };
  const show = (chat: string, state: AssistantTurn["state"], shown = true) => act(async () => {
    const turn: AssistantTurn = state === "idle" ? { state } : { state, requestId: 1, prompt: "Check again" };
    root.render(withAsk(createElement(Harness, { chat, turn, shown })));
  });
  try {
    await show("first", "waiting");
    await show("first", "waiting", false);
    assert.equal(mark(), "thinking");
    await show("first", "idle", false);
    assert.equal(mark(), "done", "the same chat completes while hidden");
    await act(async () => { vi.advanceTimersByTime(2400); });
    assert.equal(mark(), "idle");
    await show("first", "waiting");
    await show("second", "idle");
    assert.equal(mark(), "idle", "an idle chat does not complete the waiting one");
    await show("second", "waiting");
    await show("second", "unknown");
    assert.equal(mark(), "error");
    await show("first", "idle");
    assert.equal(mark(), "idle", "leaving a chat clears its finished mark");
    await show("first", "waiting");
    await act(async () => assistantNeeds.report(1));
    assert.equal(mark(), "thinking");
    await act(async () => root.render(withAsk(createElement("div"))));
    assert.equal(mark(), "needs-you", "removing a waiting panel returns to Needs you");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    assistantNeeds.report(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
