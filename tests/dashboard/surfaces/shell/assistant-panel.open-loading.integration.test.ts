// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { AssistantPanel } from "../../../../src/dashboard/surfaces/shell/assistant-panel.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { createFixtureBff } from "../../../support/helpers/dashboard/fixture-bff.js";
import { ASSISTANT_FAILURES, ASSISTANT_MODEL_COMMAND, AssistantHistoryOperationSchema, AssistantHistoryResultSchema, AssistantModelPreferenceViewSchema, type AssistantReplyPart } from "../../../../src/models/dashboard/assistant.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { assistantHistoryServer } from "../../../support/helpers/dashboard/assistant-history-server.js";
import { READ_ONLY_REASONS } from "../../../../src/dashboard/state/dashboard-access-model.js";
import { MeasurementFreeResizeObserver } from "../../../support/helpers/settings-storage-doctor-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const CHAT = "11111111-1111-4111-8111-111111111111";
const NOW = new Date().toISOString(), LATER = new Date(Date.now() + 86_400_000).toISOString();
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const usage = { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
async function served(parts: AssistantReplyPart[]) {
  const server = assistantHistoryServer();
  await server.client.assistantHistoryWrite({ operation: "create", conversationId: CHAT, title: "Filed forms" });
  const created = await server.client.assistantConversation(CHAT), now = server.now();
  const accepted = server.repository.accept({ conversationId: CHAT, expectedRevision: created.revision, messageId: randomUUID(), text: "Who filed this week?",
    modelText: "Who filed this week?", subjectRef: null, attachments: [], proposalAnswer: null, now });
  assert.ok(accepted.state === "accepted");
  assert.ok(server.repository.settle(accepted, { delivery: "answered", usage, reply: { id: randomUUID(), kind: "answer", parts, modelText: "x" } }, now));
  const conversation = await server.client.assistantConversation(CHAT);
  return { history: { chats: [{ id: CHAT, title: "Filed forms", revision: conversation.revision, createdAt: NOW, expiresAt: LATER }], selectedId: CHAT, needsYou: 0 }, conversation };
}

beforeEach(() => { vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver); sessionStorage.clear(); });
afterEach(() => { assistantOpen.set(false); vi.unstubAllGlobals(); });

function servedShell(reads: { history: unknown; conversation?: unknown; failing?: boolean }, gate?: Promise<void>) {
  const { app } = createFixtureBff();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname, get = (init?.method ?? "GET") === "GET";
    if (get && path === "/api/v1/assistant/history") {
      await gate;
      return reads.failing ? new Response("refused", { status: 500 }) : json(reads.history);
    }
    if (get && reads.conversation !== undefined && path.startsWith("/api/v1/assistant/conversations/")) return json(reads.conversation);
    return app.request(url, init);
  } });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = () => act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(HubShell, {
    settingsOpen: false,
  }))) })));
  return { host, render, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });

function holdSelections(changeOther: () => Promise<void>) {
  const send = globalThis.fetch;
  const sends: string[] = [];
  const refusal = Promise.withResolvers<void>(), readback = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
  const held = { refusal: false, readback: false, late: false };
  let verify: string | undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (pathname === "/api/v1/assistant/respond" || pathname === "/api/v1/assistant/turns") {
      sends.push(pathname);
      throw Error("Unexpected Assistant send");
    }
    if (pathname === verify) {
      const response = await send(input, init);
      held.readback = true;
      await readback.promise;
      return response;
    }
    if (pathname !== "/api/v1/assistant/history" || init?.method !== "POST") return send(input, init);
    assert.ok(typeof init.body === "string");
    const operation = AssistantHistoryOperationSchema.parse(JSON.parse(init.body));
    if (operation.operation !== "select") return send(input, init);
    if (!held.refusal) await changeOther();
    if (operation.conversationId === CHAT) {
      held.late = true;
      await late.promise;
    }
    const response = await send(input, init);
    const result = AssistantHistoryResultSchema.parse(await response.clone().json());
    if (result.state === "refused") {
      assert.equal(result.code, "ASSISTANT_CONVERSATION_STALE");
      held.refusal = true;
      await refusal.promise;
    } else if (operation.conversationId !== CHAT) {
      verify = `/api/v1/assistant/conversations/${operation.conversationId}`;
    }
    return response;
  });
  return { held, sends, refusal, readback, late };
}

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

it("keeps History through a refused selection and recovery, then saves New chat after the selection it replaced", async () => {
  const relay = await world.open("assistant-models");
  const { client, waitFor, press } = relay;
  assert.equal((await client.readProfileSession()).state, "active");
  assert.ok(typeof client.assistantHistory === "function" && typeof client.assistantHistoryWrite === "function"
    && typeof client.assistantConversation === "function");
  const assistantHistory = client.assistantHistory.bind(client);
  const assistantHistoryWrite = client.assistantHistoryWrite.bind(client);
  const assistantConversation = client.assistantConversation.bind(client);
  const other = randomUUID();
  const addMessage = async (conversationId: string, expectedRevision: number, text: string) => {
    const added = await assistantHistoryWrite({ operation: "local", conversationId, expectedRevision, messageId: randomUUID(), text });
    assert.equal(added.state, "saved");
  };
  for (const [conversationId, title] of [[other, "Travel forms"], [CHAT, "Filed forms"]] as const) {
    const saved = await client.assistantHistoryWrite({ operation: "create", conversationId, title });
    assert.ok(saved.state === "saved");
    await addMessage(conversationId, saved.revision, title);
  }
  const original = await assistantConversation(CHAT);
  const panel = () => document.querySelector("#hub-shell-assistant:not([hidden])");
  const history = () => panel()?.querySelector(".hub-history") ?? null;
  const visible = () => panel()?.querySelector("[data-hub-assistant-slot]:not([hidden])") ?? null;
  const show = async (title: string, transcript = title) => {
    await waitFor(() => visible()?.querySelector(".hub-chat-title")?.textContent === title ? visible()?.querySelector('textarea[name="message"]') : undefined, title);
    assert.equal(visible()?.querySelector('[role="log"]')?.textContent, transcript);
  };
  const checkHistory = async (selected: string) => {
    assert.ok(history());
    assert.ok(visible() === null);
    assert.equal((await assistantHistory()).selectedId, selected);
  };
  const traffic = holdSelections(async () => {
    const { revision } = await assistantConversation(other);
    await addMessage(other, revision, "Updated");
  });
  try {
    await relay.show();
    await press(() => document.querySelector("[data-startup-loading]") ? null : document, /^Assistant$/u);
    await show("Filed forms");
    await press(panel, /^History$/u);
    await press(history, /^Travel forms/u);
    await waitFor(() => traffic.held.refusal || undefined, "the held refusal");
    await checkHistory(CHAT);
    await act(async () => traffic.refusal.resolve());
    await waitFor(() => history()?.textContent?.includes(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE) || undefined, "the selection refusal");
    await checkHistory(CHAT);
    await press(history, /^Travel forms/u);
    await waitFor(() => traffic.held.readback || undefined, "the held conversation readback");
    await checkHistory(other);
    await act(async () => traffic.readback.resolve());
    await show("Travel forms", "Travel formsUpdated");
    await press(panel, /^History$/u);
    await press(history, /^Filed forms/u);
    await waitFor(() => traffic.held.late || undefined, "the held selection of Filed forms");
    await checkHistory(other);
    await press(panel, /^New chat$/u);
    await settle();
    const waiting = await assistantHistory();
    assert.equal(waiting.selectedId, other);
    assert.equal(waiting.chats.length, 2);
    await act(async () => traffic.late.resolve());
    await show("New chat", "How can I help?");
    const { selectedId } = await assistantHistory();
    assert.ok(selectedId && selectedId !== CHAT && selectedId !== other);
    assert.ok((await assistantConversation(CHAT)).revision > original.revision);
    await settle();
    assert.equal(visible()?.querySelector(".hub-chat-title")?.textContent, "New chat");
    assert.equal(visible()?.querySelector('[role="log"]')?.textContent, "How can I help?");
    assert.equal((await assistantHistory()).selectedId, selectedId);
    assert.deepEqual((await assistantConversation(CHAT)).messages, original.messages);
    assert.deepEqual(traffic.sends, []);
  } finally {
    await act(async () => {
      traffic.refusal.resolve();
      traffic.readback.resolve();
      traffic.late.resolve();
    });
  }
});

function holdPreferenceAnswer() {
  const send = globalThis.fetch;
  const submits: string[] = [];
  const decoded: { ok: boolean; valid: boolean }[] = [];
  const answer = Promise.withResolvers<void>();
  const gate = { armed: false, asked: 0, held: false };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (init?.method === "POST" && /^\/api\/v1\/(?:commands|start-plans|assistant\/(?!history$))/u.test(pathname)) {
      submits.push(pathname);
      throw Error("Unexpected submit");
    }
    const expected = gate.armed && pathname === "/api/v1/assistant/model-preference" && ++gate.asked === 1;
    const response = await send(input, init);
    if (!expected) return response;
    const body: unknown = await response.json();
    response.json = async () => {
      await answer.promise;
      decoded.push({ ok: response.ok, valid: AssistantModelPreferenceViewSchema.safeParse(body).success });
      return body;
    };
    gate.held = true;
    return response;
  });
  return { gate, submits, decoded, answer };
}

it("shows no completion on the launcher after leaving a chat that still waits for its answer", async () => {
  const relay = await world.open("assistant-models");
  const { client, waitFor, press } = relay;
  assert.equal((await client.readProfileSession()).state, "active");
  assert.ok(typeof client.assistantHistory === "function" && typeof client.assistantHistoryWrite === "function");
  const assistantHistory = client.assistantHistory.bind(client);
  const other = randomUUID();
  for (const [conversationId, title] of [[other, "Travel forms"], [CHAT, "Filed forms"]] as const) {
    assert.equal((await client.assistantHistoryWrite({ operation: "create", conversationId, title })).state, "saved");
  }
  const panel = () => document.querySelector("#hub-shell-assistant:not([hidden])");
  const ready = (title: string) => waitFor(() => {
    const chat = panel()?.querySelector("[data-hub-assistant-slot]:not([hidden])");
    return chat?.querySelector(".hub-chat-title")?.textContent === title ? chat.querySelector("#hub-model-trigger:enabled") : undefined;
  }, `${title} with an enabled composer`);
  const launcher = () => document.querySelector("[data-assistant-launcher]");
  const mark = () => {
    const icon = launcher()?.querySelector("svg");
    return icon ? icon.getAttribute("data-state") ?? "idle" : "missing";
  };
  const marks = ["thinking"];
  const observer = new MutationObserver(() => {
    const next = mark();
    if (next !== marks.at(-1)) marks.push(next);
  });
  const traffic = holdPreferenceAnswer();
  try {
    await relay.show();
    await press(() => document.querySelector("[data-startup-loading]") ? null : document, /^Assistant$/u);
    await ready("Filed forms");
    const button = launcher(), field = panel()?.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    assert.ok(button && field);
    assert.equal(mark(), "idle");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, ASSISTANT_MODEL_COMMAND);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    traffic.gate.armed = true;
    await press(panel, /^Send message$/u);
    await waitFor(() => traffic.gate.held || undefined, "the held model preference answer");
    assert.equal(mark(), "thinking");
    observer.observe(button, { attributes: true, attributeFilter: ["data-state"], childList: true, subtree: true });

    await press(panel, /^History$/u);
    await press(() => panel()?.querySelector(".hub-history") ?? null, /^Travel forms/u);
    await ready("Travel forms");
    await press(panel, /^Close assistant$/u);
    assert.equal(button.getAttribute("aria-expanded"), "false");
    assert.deepEqual(marks, ["thinking", "idle"], "the launcher goes from thinking straight to idle for the other chat");

    assert.deepEqual(traffic.decoded, []);
    await act(async () => traffic.answer.resolve());
    await waitFor(() => traffic.decoded.length > 0 || undefined, "the late model preference answer to be read");
    await act(async () => undefined);
    assert.deepEqual(traffic.decoded, [{ ok: true, valid: true }]);
    assert.equal(traffic.gate.asked, 1);
    assert.ok(launcher() === button, "the observed launcher is still the one on screen");
    assert.equal(mark(), "idle");
    assert.deepEqual(marks, ["thinking", "idle"], "the late answer leaves the launcher idle");
    assert.equal((await assistantHistory()).selectedId, other);
    assert.deepEqual(traffic.submits, []);
    assert.deepEqual(relay.stored.runs(), []);
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    observer.disconnect();
    await act(async () => traffic.answer.resolve());
  }
});

it("opens an empty New chat panel with a header, empty state and composer when no chat is stored", async () => {
  const shell = servedShell({ history: { chats: [], selectedId: null, needsYou: 0 } });
  try {
    await shell.render(); await act(async () => assistantOpen.set(true)); await settle();
    const panel = shell.host.querySelector("#hub-panel-assistant"); assert.ok(panel, "the panel renders");
    assert.equal(panel.querySelector(".hub-chat-title")?.textContent, "New chat");
    const conversation = panel.querySelector('[role="log"]');
    assert.equal(conversation?.textContent, "How can I help?");
    assert.ok(conversation?.querySelector('svg[aria-hidden="true"]'), "the Relay mark renders above the question");
    assert.ok(panel.querySelector('textarea[name="message"]'), "the composer renders");
    assert.ok(panel.querySelector('[aria-label="History"]') && panel.querySelector('[aria-label="Close assistant"]'));
  } finally { await shell.close(); }
});

it("shows skeleton title, model chip and transcript while history loads, never the loading text, then the loaded chat", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const shell = servedShell(await served([{ kind: "text", runs: [{ kind: "plain", text: "Done." }] }]), gate);
  try {
    await shell.render(); await act(async () => assistantOpen.set(true)); await settle();
    const panel = shell.host.querySelector("#hub-panel-assistant"); assert.ok(panel);
    assert.ok(panel.querySelector(".hub-chat-title [data-slot='skeleton']"), "skeleton title");
    assert.ok(panel.querySelector(".hub-model-text [data-slot='skeleton']"), "skeleton model chip");
    assert.ok(panel.querySelector('[aria-label="Loading chat"] [data-slot="skeleton"]'), "skeleton transcript");
    assert.doesNotMatch(panel.textContent ?? "", /Loading chat history|Loading ChatGPT account|How can I help\?|Model unavailable/u);
    release(); await settle(); await settle();
    const loaded = shell.host.querySelector("#hub-panel-assistant"); assert.ok(loaded);
    assert.equal(loaded.querySelector(".hub-chat-title")?.textContent, "Filed forms");
    assert.equal(loaded.querySelector("[data-slot='skeleton']") === null, true);
  } finally { release(); await shell.close(); }
});

it.each([false, true])("keeps focus ownership when held history loads (outside focus: %s)", async outside => {
  const gate = Promise.withResolvers<void>();
  const shell = servedShell(await served([{ kind: "text", runs: [{ kind: "plain", text: "Done." }] }]), gate.promise);
  const other = document.body.appendChild(document.createElement("button"));
  try {
    await shell.render();
    await act(async () => assistantOpen.set(true));
    await settle();
    const panel = shell.host.querySelector<HTMLElement>("#hub-shell-assistant");
    assert.ok(panel?.contains(document.activeElement));
    assert.equal(document.activeElement?.getAttribute("aria-label"), "History");
    if (outside) await act(async () => other.focus());
    gate.resolve();
    await settle();
    await settle();
    const loaded = shell.host.querySelector<HTMLElement>("#hub-shell-assistant");
    assert.ok(loaded && loaded !== panel);
    assert.ok(outside ? document.activeElement === other : loaded.contains(document.activeElement));
    if (!outside) assert.equal(document.activeElement?.getAttribute("aria-label"), "History");
  } finally {
    gate.resolve();
    other.remove();
    await shell.close();
  }
});

it("opens with the mouse without a focus ring on History and shows the ring at the next key press", async () => {
  const gate = Promise.withResolvers<void>();
  const shell = servedShell(await served([{ kind: "text", runs: [{ kind: "plain", text: "Done." }] }]), gate.promise);
  try {
    await shell.render();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      assistantOpen.set(true);
    });
    await settle();
    const history = document.activeElement;
    assert.equal(history?.getAttribute("aria-label"), "History");
    assert.equal(history?.hasAttribute("data-quiet-focus"), true);
    await act(async () => { history?.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true })); });
    assert.equal(document.activeElement === history, true);
    assert.equal(history?.hasAttribute("data-quiet-focus"), false);
  } finally {
    gate.resolve();
    await shell.close();
  }
});

it("renders a served reply's bullets and bold parts as a list and strong text, and leaves markup in text literal", async () => {
  const shell = servedShell(await served([{ kind: "text", runs: [{ kind: "plain", text: "Two people filed:" }] },
    { kind: "bullets", items: [[{ kind: "plain", text: "Lin Ortega: filed 04/30" }], [{ kind: "plain", text: "Sam Patel: filed 05/02" }]] },
    { kind: "bullets", items: [[{ kind: "plain", text: "Lin Ortega has a phone number" }], [{ kind: "plain", text: "Sam Patel has none" }]] },
    { kind: "text", runs: [{ kind: "bold", text: "Next steps:" }, { kind: "plain", text: " confirm. {{link}} ~~gone~~" }] }]));
  try {
    await shell.render(); await act(async () => assistantOpen.set(true)); await settle(); await settle();
    const log = shell.host.querySelector('[role="log"]'); assert.ok(log);
    assert.deepEqual([...log.querySelectorAll("li")].map(item => item.textContent), ["Lin Ortega has a phone number", "Sam Patel has none"]);
    assert.deepEqual([...log.querySelectorAll("dl.reply-facts :is(dt, dd)")].map(item => item.textContent), ["Lin Ortega", "filed 04/30", "Sam Patel", "filed 05/02"]);
    assert.equal(log.querySelector("strong")?.textContent, "Next steps:");
    assert.doesNotMatch(log.textContent ?? "", /\*\*|^- /mu);
    assert.match(log.textContent ?? "", /\{\{link\}\} ~~gone~~/u);
    assert.equal(log.querySelector(".hub-message button") === null, true, "no link buttons in served replies");
  } finally { await shell.close(); }
});

it.each([
  ["the environment is unavailable", READ_ONLY_REASONS.unavailable, "Open Settings", false],
  ["the dashboard shows samples", READ_ONLY_REASONS.sample, undefined, true],
])("says the problem once when %s", async (_, readOnlyReason, action, namesModel) => {
  const served = { state: { draft: "", messages: [], sequence: 0, turn: { state: "idle" as const } }, canCompose: false, readOnlyReason, accountAvailable: false,
    accountAction: "settings" as const, accountNotice: readOnlyReason, accountRetry() {}, onAction() {} };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(AssistantPanel, {
      conversationPort: { initial: () => ({ id: "chat", title: "New chat", files: [] }) }, served: served as never, controls: { onOpenSettings() {} },
    })))));
    const alert = host.querySelector('.hub-panel-content > [role="alert"]');
    assert.equal(alert?.querySelector("button")?.textContent, action);
    assert.equal(host.textContent?.includes(readOnlyReason), true);
    assert.equal(host.textContent?.includes("Model unavailable"), namesModel);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("keeps the composer editable while showing the typing row", async () => {
  const actions: unknown[] = [];
  const served = { state: { draft: "", messages: [{ id: "m1", role: "operator" as const, text: "Hello" }], sequence: 1, turn: { state: "waiting" as const } }, canCompose: true, accountAvailable: true,
    accountAction: "settings" as const, accountNotice: "", accountRetry() {}, models: undefined, chooseModel() {}, onAction: (action: unknown) => { actions.push(action); }, revision: "",
    confirmRefusal: undefined, forgetSession() {}, authorityKey: "", stageAttachment: async () => { throw new Error("unused"); }, statusText: "", footnote: "" };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(AssistantPanel, {
      conversationPort: { initial: () => ({ id: "chat", title: "New chat", files: [] }) }, served: served as never,
      history: { modelPreference: { slug: "gpt-6.1-sol", effort: "medium" } },
    })))));
    const row = host.querySelector(".hub-typing"); assert.ok(row, "typing row");
    assert.equal(row.getAttribute("role"), "status");
    assert.match(row.textContent ?? "", /Preparing a reply…/u);
    assert.ok(row.closest(".hub-assistant-line"), "aligned with the assistant messages");
    assert.equal(row.querySelectorAll("button").length, 0);
    assert.deepEqual(actions, []);
    const field = host.querySelector<HTMLTextAreaElement>('textarea[name="message"]'); assert.ok(field);
    assert.equal(field.disabled, false);
    assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="Add files"]')?.disabled, false);
    assert.equal(host.querySelector<HTMLButtonElement>('[aria-label="Ask before every action"]')?.disabled, false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "A follow-up");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(field.value, "A follow-up");
    assert.deepEqual(actions, [{ type: "edit", value: "A follow-up" }]);
    assert.ok(host.querySelector(".hub-typing"), "typing a new message leaves the active reply visible");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each([["on the first read", true], ["after the chat was loaded", false]])("shows only the failure when the chat history cannot be read %s, and Retry reads it again", async (_, first) => {
  const reads = { ...await served([{ kind: "text", runs: [{ kind: "plain", text: "Two people filed." }] }]), failing: first };
  const shell = servedShell(reads);
  const log = () => shell.host.querySelector('[role="log"]');
  try {
    await shell.render();
    await settle();
    if (!first) await vi.waitFor(() => assert.match(log()?.textContent ?? "", /Two people filed\./u));
    reads.failing = true;
    await act(async () => assistantOpen.set(true));
    await vi.waitFor(() => assert.equal(log()?.textContent, "Could not load chat historyRetry"));
    reads.failing = false;
    await act(async () => log()?.querySelector("button")?.click());
    await vi.waitFor(() => assert.match(log()?.textContent ?? "", /Who filed this week\?.*Two people filed\./u));
    assert.equal(log()?.querySelector('[role="alert"]') === null, true);
    assert.ok(shell.host.querySelector("#hub-shell-assistant")?.contains(document.activeElement));
  } finally { await shell.close(); }
});

const UNSAVED = "The reply was not saved. Do not resend it; ask again as a new message.";
const OLD_TURN = [{ id: "m1", role: "operator", text: "Old question" }, { id: "m2", role: "assistant", text: "Old answer" }];
it.each([
  ["waits for its reply", "waiting", [...OLD_TURN, { id: "m3", role: "operator", text: "New question" }], ["Could not load chat historyRetryNew questionPreparing a reply…", []]],
  ["was answered", "idle", OLD_TURN, ["Could not load chat historyRetry", []]],
  ["was refused", "idle", [
    ...OLD_TURN,
    { id: "m3", role: "operator", text: "New question" },
    { id: "m3-refused", role: "assistant", text: ASSISTANT_FAILURES.ASSISTANT_USAGE_LIMIT, code: "ASSISTANT_USAGE_LIMIT" },
  ], ["Could not load chat historyRetryNew question", ["Your ChatGPT messages are used up for now. "]]],
  ["was not saved", "idle", [
    ...OLD_TURN,
    { id: "m3", role: "operator", text: "New question" },
    { id: "m3-unknown", role: "assistant", text: UNSAVED },
  ], [`Could not load chat historyRetryNew question${UNSAVED}`, []]],
])("under a failed chat history, the last message sent %s", async (_, turn, messages, [expected, cards]) => {
  const state = { draft: "", messages, sequence: 1, turn: { state: turn } };
  const served = { state, canCompose: true, accountAvailable: true, accountAction: "settings" as const, accountNotice: "", accountRetry() {}, onAction() {} };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(AssistantPanel, {
      conversationPort: { initial: () => ({ id: "chat", title: "New chat", files: [] }) }, served: served as never,
      history: { notice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE, onRetry() {} },
    })))));
    assert.equal(host.querySelector('[role="log"]')?.textContent, expected);
    assert.deepEqual([...host.querySelectorAll(".hub-chat-notice")].map(card => card.textContent), cards);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
