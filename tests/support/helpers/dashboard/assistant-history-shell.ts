import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { createDashboardClient, createRowStore } from "../../../../src/dashboard/client/index.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../../src/dashboard/surfaces/shell/hub-shell.js";
import { ChatGptAccountContext, createPreviewChatGptAccountPort } from "../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import {
  ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, AssistantHistoryOperationSchema, AssistantTurnOperationSchema,
  type AssistantHistoryOperation, type AssistantTurnOperation,
} from "../../../../src/models/dashboard/assistant.js";
import { assistantHistoryServer } from "./assistant-history-server.js";
import { createFixtureBff } from "./fixture-bff.js";
import { commandBindingFixture } from "./run-wiring-logs-harness.js";
import { MeasurementFreeResizeObserver } from "../settings-storage-doctor-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
export const CHAT = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
export function setupHistoryShell(): void {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
    sessionStorage.clear();
  });
  afterEach(() => {
    assistantOpen.set(false);
    vi.unstubAllGlobals();
  });
}

export function seedWaiting(server: ReturnType<typeof assistantHistoryServer>, conversationId = CHAT) {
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

type HistoryServer = ReturnType<typeof assistantHistoryServer>;
type ShellOptions = Readonly<{
  sample?: boolean;
  answerSend?: boolean;
  answeredOther?: boolean;
  title?: string;
  detail?: (id: string, response: Response) => Promise<Response>;
  draft?: (input: Extract<AssistantHistoryOperation, { operation: "draft" }>, write: () => Promise<Response>) => Promise<Response>;
  editReceipt?: (input: Extract<AssistantHistoryOperation, { operation: "rename" | "clear" }>, response: Response) => Response;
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

async function writeHistory(server: HistoryServer, body: RequestInit["body"], options?: ShellOptions): Promise<Response> {
  assert.ok(typeof body === "string");
  const operation = AssistantHistoryOperationSchema.parse(JSON.parse(body));
  const write = async () => Response.json(await server.client.assistantHistoryWrite(operation));
  if ((operation.operation === "rename" || operation.operation === "clear") && options?.editReceipt) {
    return options.editReceipt(operation, await write());
  }
  return operation.operation === "draft" && options?.draft ? options.draft(operation, write) : write();
}

function changeTurn(server: HistoryServer, body: RequestInit["body"], options?: ShellOptions): Response {
  assert.ok(typeof body === "string");
  const operation = AssistantTurnOperationSchema.parse(JSON.parse(body));
  if (operation.operation === "enqueue" && (options?.answerSend || options?.title === "New chat")) {
    const preference = { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT };
    assert.equal(server.repository.changeQueue(operation, server.now(), preference), true);
    answerQueued(server, operation);
  } else {
    assert.equal(operation.operation, "edit");
    assert.equal(server.repository.changeQueue(operation, server.now()), true);
  }
  return Response.json({ state: "updated" });
}

async function readConversation(server: HistoryServer, id: string, options?: ShellOptions): Promise<Response> {
  const response = Response.json({ ...await server.client.assistantConversation(id), turnQueue: server.repository.queueView(id, server.now()) });
  return options?.detail ? options.detail(id, response) : response;
}

function historyClient(
  server: HistoryServer, app: ReturnType<typeof createFixtureBff>["app"],
  opened: Promise<void>, options?: ShellOptions,
) {
  return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api/v1/assistant/", "");
    if (init?.method === "POST") {
      if (path === "history") return writeHistory(server, init.body, options);
      if (path === "turns") return changeTurn(server, init.body, options);
    }
    if ((init?.method ?? "GET") !== "GET" || path.startsWith("/")) return app.request(url, init);
    await opened;
    if (path === "history") return Response.json(await server.client.assistantHistory());
    const id = path.split("/")[1];
    return id === undefined ? app.request(url, init) : readConversation(server, id, options);
  } });
}

export async function shell(openAtOnce: boolean, commands?: DashboardCommandBinding, waiting?: string, options?: ShellOptions) {
  const server = assistantHistoryServer(), { app } = createFixtureBff();
  for (const [conversationId, title] of [[OTHER, "Other chat"], [CHAT, options?.title ?? "Saved chat"]] as const) {
    await server.client.assistantHistoryWrite({ operation: "create", conversationId, title });
  }
  if (options?.answeredOther) {
    const other = await server.client.assistantConversation(OTHER);
    const operation = { operation: "enqueue", expectedQueueRevision: 0, request: {
      conversationId: OTHER, expectedRevision: other.revision, messageId: randomUUID(), message: "Previous question",
    } } as const;
    assert.equal(server.repository.changeQueue(operation, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT }), true);
    answerQueued(server, operation);
  }
  const list = await server.client.assistantHistory();
  const revision = list.chats.find(chat => chat.id === CHAT)?.revision ?? assert.fail();
  await server.client.assistantHistoryWrite({ operation: "select", conversationId: CHAT, expectedRevision: revision });
  if (waiting !== undefined) seedWaiting(server, waiting);
  const opened = Promise.withResolvers<void>();
  if (!openAtOnce) opened.resolve();
  const connect = () => historyClient(server, app, opened.promise, options);
  const client = connect();
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const shellNode = createElement(HubShell, { settingsOpen: false, commands });
  const account = createPreviewChatGptAccountPort();
  if (options) await account.signIn({ usePlan: true });
  const children = createElement(TooltipProvider, null, createElement(ToastProvider, null, options
    ? createElement(ChatGptAccountContext.Provider, { value: { ...account, mode: "live" } }, shellNode) : shellNode));
  const dashboard = createElement(DashboardClientProvider, { client, children });
  await act(async () => root.render(options?.sample ? createElement(DashboardAccessContext.Provider, { value: "sample" }, dashboard) : dashboard));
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

export async function typeDraft(text: string) {
  const field = document.querySelector<HTMLTextAreaElement>('#hub-panel-assistant textarea[name="message"]');
  assert.ok(field && !field.disabled);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

export async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector);
  assert.ok(button, selector);
  await act(async () => button.click());
}

export function historyFeed() {
  const rows = createRowStore(), { binding } = commandBindingFixture(), serverId = randomUUID();
  const commands: DashboardCommandBinding = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  const report = (other: number) => rows.apply([{ model: "assistant", key: "chats", value: { state: "available",
    value: { serverId, change: other, chats: [{ id: CHAT, change: 1 }, { id: OTHER, change: other }] } } }]);
  report(1);
  return { commands, report };
}

export async function confirmEdit(action: "Rename" | "Delete", original: string, title: string) {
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

export async function editEvidence(client: Pick<ReturnType<typeof assistantHistoryServer>["client"], "assistantHistory">, id = OTHER) {
  const row = (await client.assistantHistory()).chats.find(chat => chat.id === id);
  assert.ok(row);
  return { expectedRevision: row.revision, expectedEditToken: row.editToken };
}

export async function delayedPeerDraft(queued: boolean, detail?: ShellOptions["detail"], commands?: DashboardCommandBinding) {
  const release = Promise.withResolvers<void>();
  let pending = false;
  const view = await shell(true, commands, undefined, {
    detail,
    draft: async (input, write) => {
      if (input.composer === "Local text") {
        pending = true;
        await release.promise;
      }
      return write();
    },
  });
  const peer = view.connect();
  const peerDraft = { operation: "draft", conversationId: CHAT, draft: "Peer draft", composer: "Peer composer" } as const;
  async function refuse() {
    const field = await typeDraft("Local text");
    const started = pending;
    const local = queued ? "Later text" : "Local text";
    if (queued) await typeDraft(local);
    await click('#hub-panel-assistant [aria-label="History"]');
    const start = view.server.writes.length;
    await click('[aria-label="Delete chat Saved chat"]');
    const dialog = document.querySelector('[role="dialog"]');
    const result = await peer.assistantHistoryWrite?.(peerDraft);
    const saved = await view.server.client.assistantConversation(CHAT);
    await act(async () => release.resolve());
    await view.settle();
    return { field, saved, start, local, started, dialog, result };
  }
  return { view, peer, peerDraft, release, refuse };
}
