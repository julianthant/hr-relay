// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { ChatGptAccountContext } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DashboardCommandBinding } from '../../../../src/dashboard/app/dashboard-app-model.js';
import { createRowStore, type AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { createAssistantController, useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createChatReads } from '../../../../src/dashboard/surfaces/assistant/assistant-chat-reads-model.js';
import { historyFor } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-state.js';
import { createAssistantHistory, type AssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import {
  ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, ASSISTANT_MODEL_COMMAND,
  type AssistantDataTarget, type AssistantM1ConversationWire, type AssistantM1Request, type AssistantTurnOperation,
} from '../../../../src/models/dashboard/assistant.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { assistantConnectedAccount } from '../../../support/fixtures/dashboard/assistant-connected-account.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { commandBindingFixture } from '../../../support/helpers/dashboard/run-wiring-logs-harness.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let server: ReturnType<typeof assistantHistoryServer>;
let root: Root;
let current: ReturnType<typeof useAssistantController>;
let chatId: string;
let servedChat: { client: AssistantQueries; history: AssistantHistory };
let reads = 0;
let listReads = 0;
let enqueues = 0;
let navigations: AssistantDataTarget[];
let steerId: string | undefined;
let preference: PromiseWithResolvers<never>;
let reply: PromiseWithResolvers<ScriptedReply> | undefined;
let replySignals: (AbortSignal | undefined)[];
let heldRead: PromiseWithResolvers<void> | undefined;
let readSignal: AbortSignal | undefined;
let readSignals: (AbortSignal | undefined)[];
let restoredChain: AssistantM1ConversationWire['chain'];
let visibility: DocumentVisibilityState = 'visible';
let render: (panelOpen: boolean, commands?: DashboardCommandBinding, direct?: true) => Promise<void>;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function show(next: DocumentVisibilityState): Promise<void> {
  visibility = next;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
}
async function readsDuring(ms: number): Promise<number> {
  const before = reads;
  await pass(ms);
  return reads - before;
}

function servedRows() {
  const rows = createRowStore();
  const { binding } = commandBindingFixture();
  const commands: DashboardCommandBinding = { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, rows } } };
  const serverId = randomUUID();
  const report = (change: number) => act(async () => {
    rows.apply([{ model: 'assistant', key: 'chats', value: { state: 'available', value: { serverId, change, chats: [{ id: chatId, change }] } } }]);
  });
  return { commands, report, rows };
}

beforeEach(async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  visibility = 'visible';
  server = assistantHistoryServer();
  preference = Promise.withResolvers<never>();
  reply = undefined;
  replySignals = [];
  heldRead = undefined;
  readSignal = undefined;
  readSignals = [];
  navigations = [];
  restoredChain = undefined;
  const client = resultClient({
    ...server.client,
    assistantModelPreference: () => preference.promise,
    async assistantHistory() {
      listReads += 1;
      return server.client.assistantHistory();
    },
    async assistantConversation(id: string, signal?: AbortSignal) {
      reads += 1;
      readSignal = signal;
      readSignals.push(signal);
      const held = heldRead?.promise, chain = restoredChain;
      const turnQueue = server.repository.queueView(id, server.now());
      const view = await server.client.assistantConversation(id);
      await held;
      return { ...view, ...(chain === undefined ? {} : { chain }), turnQueue: turnQueue && steerId ? { ...turnQueue, steerId } : turnQueue };
    },
    async assistantChangeTurn(operation: AssistantTurnOperation) {
      if (operation.operation === 'steer') {
        assert.equal(operation.conversationId, chatId);
        steerId = operation.messageId;
        return { state: 'updated' as const };
      }
      assert.ok(operation.operation === 'enqueue');
      enqueues += 1;
      server.repository.changeQueue(operation, server.now(), { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT });
      return { state: 'updated' as const };
    },
    async assistantRespond(_request: AssistantM1Request, signal?: AbortSignal): Promise<ScriptedReply> {
      assert.ok(reply, 'unexpected direct send');
      replySignals.push(signal);
      return reply.promise;
    },
  });
  const { assistantChangeTurn: _queueOperation, ...directTransport } = client;
  const directClient = { ...directTransport, async assistantConversation(id: string, signal?: AbortSignal) {
    const { turnQueue: _queueView, ...view } = await directTransport.assistantConversation(id, signal);
    return view;
  } };
  const portal = { getItem: () => null, removeItem() {} };
  const history = await createAssistantHistory(client, portal, server.profileId, new AbortController().signal);
  servedChat = { client, history };
  let directHistory: typeof history | undefined;
  const selected = history.chats.selectedId?.();
  if (selected === undefined) throw new Error('missing chat');
  chatId = selected;
  const onNavigation = (target: AssistantDataTarget) => navigations.push(target);
  function Harness({ panelOpen, commands, direct }: { panelOpen: boolean; commands?: DashboardCommandBinding; direct?: true | undefined }) {
    current = useAssistantController(direct ? directClient : client, server.profileId, {
      history: direct ? directHistory : history, chatId, panelOpen, commands, shellMounted: false, onNavigation,
    });
    return null;
  }
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  render = async (panelOpen, commands, direct) => {
    if (direct && directHistory === undefined) {
      const now = server.now(), stored = server.repository.conversation(chatId, now);
      assert.ok(stored);
      server.repository.apply({ operation: 'local', conversationId: chatId, expectedRevision: stored.revision,
        messageId: randomUUID(), text: 'Earlier reply' }, now);
      directHistory = await createAssistantHistory(directClient, portal, server.profileId, new AbortController().signal);
    }
    await act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: assistantConnectedAccount }, createElement(Harness, { panelOpen, commands, direct }))));
  };
  reads = 0;
  listReads = 0;
  enqueues = 0;
  steerId = undefined;
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.close();
});

it('does not read an idle chat while the panel is closed and reads it at once when the panel opens', async () => {
  await render(false);
  expect(await readsDuring(10_000)).toBe(0);
  await render(true);
  expect(reads).toBe(1);
  expect(await readsDuring(4_000)).toBe(0);
  await render(false);
  expect(await readsDuring(10_000)).toBe(0);
});

it('does not read an idle chat while the window is hidden and reads it at once on return', async () => {
  await render(true);
  await show('hidden');
  expect(await readsDuring(10_000)).toBe(0);
  const before = reads;
  await show('visible');
  expect(reads - before).toBe(1);
  expect(await readsDuring(4_000)).toBe(0);
});

it('follows a visible waiting reply every two seconds, pauses away and resumes once', async () => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  expect(current.state.turnQueue?.items).toHaveLength(1);
  expect(await readsDuring(8_000)).toBe(4);
  const beforeClose = reads;
  await render(false);
  expect(reads).toBe(beforeClose);
  expect(await readsDuring(8_000)).toBe(0);
  await show('hidden');
  await render(true);
  expect(await readsDuring(8_000)).toBe(0);
  const before = reads;
  await show('visible');
  expect(reads - before).toBe(1);
  expect(await readsDuring(2_000)).toBe(1);
  expect(current.state.turnQueue?.items).toHaveLength(1);
});

function settleQueuedReply(replyText: string, navigation?: AssistantDataTarget): void {
  const now = server.now(), head = server.repository.queueHead(chatId, now);
  assert.ok(head);
  const { message, messageId, expectedRevision } = head.request;
  const accepted = server.repository.accept({ conversationId: chatId, expectedRevision, messageId, text: message, modelText: message,
    subjectRef: null, attachments: [], proposalAnswer: null, now, queued: true });
  assert.ok(accepted.state === 'accepted');
  server.repository.settle(accepted, {
    delivery: 'answered', usage: { state: 'measured', callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    reply: { id: randomUUID(), kind: 'answer', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: replyText }] }],
      modelText: replyText, ...(navigation === undefined ? {} : { navigation }) },
  }, now);
}

it('follows a closed queued reply only when the server reports its update', async () => {
  const { commands, report } = servedRows();
  await render(true, commands);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  await render(false, commands);
  expect(await readsDuring(4_000)).toBe(0);

  const replyText = 'Settled without an open panel';
  settleQueuedReply(replyText);
  await show('hidden');
  const before = reads;
  await report(1);
  await report(2);
  expect(reads).toBe(before);
  await show('visible');
  expect(reads - before).toBe(1);
  expect(current.state.messages.at(-1)?.text).toBe(replyText);
  expect(current.state.turnQueue?.items).toEqual([]);
  expect(await readsDuring(8_000)).toBe(0);
});

it.each([
  { order: 'hide listener first', responseFirst: false },
  { order: 'reply before the hide listener', responseFirst: true },
])('keeps a held queued reply and navigation hidden with $order', async ({ responseFirst }) => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  const target = { kind: 'page', page: 'analytics' } as const;
  settleQueuedReply('Settled queued reply', target);
  const held = heldRead = Promise.withResolvers<void>();
  try {
    expect(await readsDuring(2_000)).toBe(1);
    const reading = readSignal;
    assert.ok(reading);
    if (responseFirst) {
      visibility = 'hidden';
      await act(async () => { held.resolve(); });
    }
    await show('hidden');
    expect(reading.aborted).toBe(!responseFirst);
    heldRead = undefined;
    await act(async () => { held.resolve(); });
    expect(current.state.messages.some(message => message.text === 'Settled queued reply')).toBe(false);
    expect(navigations).toEqual([]);
    expect(await readsDuring(4_000)).toBe(0);

    const before = reads;
    await show('visible');
    expect(reads - before).toBe(1);
    expect(current.state.messages.at(-1)?.text).toBe('Settled queued reply');
    expect(navigations).toEqual([target]);
    expect(current.state.turnQueue?.items).toEqual([]);
    expect(enqueues).toBe(1);
    expect(await readsDuring(4_000)).toBe(0);
    expect(navigations).toEqual([target]);
  } finally {
    held.resolve();
  }
});

it('catches up on reopen when a closed queue update was lost and ignores an old read', async () => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  const stale = heldRead = Promise.withResolvers<void>();
  expect(await readsDuring(2_000)).toBe(1);
  const previous = readSignal;
  assert.ok(previous);
  await render(false);
  expect(previous.aborted).toBe(true);
  settleQueuedReply('Settled while the panel was closed');
  heldRead = undefined;
  expect(await readsDuring(4_000)).toBe(0);

  await show('hidden');
  const before = reads;
  await render(true);
  expect(reads).toBe(before);
  await show('visible');
  expect(reads - before).toBe(1);
  expect(current.state.messages.at(-1)?.text).toBe('Settled while the panel was closed');
  expect(current.state.turnQueue?.items).toEqual([]);
  await act(async () => { stale.resolve(); });
  expect(current.state.messages.at(-1)?.text).toBe('Settled while the panel was closed');
  expect(current.state.turnQueue?.items).toEqual([]);
  expect(await readsDuring(4_000)).toBe(0);
});

it('pauses direct progress while hidden or closed and lets the original reply finish', async () => {
  await render(true, undefined, true);
  expect(current.state.restored).toBe(true);
  expect(current.state.turnQueue).toBeUndefined();
  expect(current.state.messages.at(-1)?.text).toBe('Earlier reply');
  reply = Promise.withResolvers<ScriptedReply>();
  await act(async () => {
    current.onAction({ type: 'edit', value: 'Check this' });
    current.onAction({ type: 'send' });
  });
  expect(await readsDuring(499)).toBe(0);
  const response = heldRead = Promise.withResolvers<void>();
  expect(await readsDuring(1)).toBe(1);
  const progress = readSignal;
  const [send] = replySignals;
  assert.ok(progress && send);
  await show('hidden');
  expect(progress.aborted).toBe(true);
  expect(send.aborted).toBe(false);
  heldRead = undefined;
  await act(async () => { response.resolve(); });
  expect(await readsDuring(4_000)).toBe(0);

  const before = reads;
  await show('visible');
  expect(reads - before).toBe(1);
  expect(await readsDuring(500)).toBe(1);
  await render(false, undefined, true);
  expect(await readsDuring(4_000)).toBe(0);
  const beforeOpen = reads;
  await render(true, undefined, true);
  expect(reads - beforeOpen).toBe(1);
  await render(false, undefined, true);
  const answer = reply;
  await act(async () => { answer.resolve({ state: 'answered', text: 'Original reply' }); });
  expect(current.state.messages.at(-1)?.text).toBe('Original reply');
  expect(replySignals).toHaveLength(1);
  expect(send.aborted).toBe(false);
  expect(await readsDuring(4_000)).toBe(0);
});

it('discards a direct poll response that lands before the hide listener runs', async () => {
  await render(true, undefined, true);
  reply = Promise.withResolvers<ScriptedReply>();
  const answer = reply;
  await act(async () => {
    current.onAction({ type: 'edit', value: 'Check this' });
    current.onAction({ type: 'send' });
  });
  heldRead = Promise.withResolvers<void>();
  const late = heldRead;
  restoredChain = { id: randomUUID(), state: 'running', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: 'Hidden poll progress' }] }] };
  try {
    expect(await readsDuring(500)).toBe(1);
    visibility = 'hidden';
    await act(async () => { late.resolve(); });
    expect(current.state.messages.map(message => message.text)).toEqual(['Earlier reply', 'Check this']);
    await show('hidden');
    expect(await readsDuring(4_000)).toBe(0);
    heldRead = undefined;
    restoredChain = undefined;
    const before = reads;
    await show('visible');
    expect(reads - before).toBe(1);
    await act(async () => { answer.resolve({ state: 'answered', text: 'Original reply' }); });
    expect(current.state.messages.map(message => message.text)).toEqual(['Earlier reply', 'Check this', 'Original reply']);
    expect(replySignals).toHaveLength(1);
    expect(await readsDuring(4_000)).toBe(0);
  } finally {
    late.resolve();
    answer.resolve({ state: 'answered', text: 'Original reply' });
  }
});

it.each([
  { order: 'hide listener first', responseFirst: false },
  { order: 'response before the hide listener', responseFirst: true },
])('restores direct progress once on reveal after $order', async ({ responseFirst }) => {
  await render(false, undefined, true);
  await show('hidden');
  const before = reads;
  await render(true, undefined, true);
  expect(reads).toBe(before);
  expect(await readsDuring(4_000)).toBe(0);

  const stale = heldRead = Promise.withResolvers<void>();
  restoredChain = { id: randomUUID(), state: 'running', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: 'Old restored progress' }] }] };
  try {
    await show('visible');
    expect(reads - before).toBe(1);
    const original = readSignal;
    assert.ok(original);
    expect(original.aborted).toBe(false);
    if (responseFirst) {
      visibility = 'hidden';
      await act(async () => { stale.resolve(); });
    }
    await show('hidden');
    expect(original.aborted).toBe(!responseFirst);
    await act(async () => { stale.resolve(); });
    expect(current.state.messages.map(message => message.text)).toEqual(['Earlier reply']);
    expect(await readsDuring(4_000)).toBe(0);

    heldRead = undefined;
    restoredChain = { id: randomUUID(), state: 'running', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: 'Current restored progress' }] }] };
    await show('visible');
    expect(reads - before).toBe(2);
    expect(current.state.messages.map(message => message.text)).toEqual(['Earlier reply', 'Current restored progress']);
    await show('hidden');
    await show('visible');
    expect(reads - before).toBe(2);
    expect(await readsDuring(4_000)).toBe(0);
  } finally {
    stale.resolve();
  }
});

it('retires a held restoration before direct progress and ignores its chain after settlement', async () => {
  await render(false, undefined, true);
  expect(current.state.restored).toBe(true);
  expect(current.state.turnQueue).toBeUndefined();
  expect(current.state.messages.map(message => message.text)).toEqual(['Earlier reply']);
  const before = readSignals.length;
  const restoration = heldRead = Promise.withResolvers<void>();
  const progress = Promise.withResolvers<void>();
  reply = Promise.withResolvers<ScriptedReply>();
  restoredChain = { id: randomUUID(), state: 'running', parts: [{ kind: 'text', runs: [{ kind: 'plain', text: 'Stale restored progress' }] }] };
  try {
    await render(true, undefined, true);
    const restore = readSignals[before];
    assert.ok(restore);
    expect(readSignals.slice(before)).toHaveLength(1);
    expect(restore.aborted).toBe(false);
    restoredChain = undefined;
    heldRead = progress;
    await act(async () => {
      current.onAction({ type: 'edit', value: 'Check this' });
      current.onAction({ type: 'send' });
    });
    expect(restore.aborted).toBe(true);
    expect(await readsDuring(499)).toBe(0);
    expect(await readsDuring(1)).toBe(1);
    const poll = readSignals[before + 1], [send] = replySignals;
    assert.ok(poll && send);
    expect(readSignals.slice(before).filter(signal => !signal?.aborted)).toEqual([poll]);
    expect(await readsDuring(500)).toBe(0);

    const answer = reply;
    await act(async () => { answer.resolve({ state: 'answered', text: 'Original reply' }); });
    expect(poll.aborted).toBe(true);
    expect(send.aborted).toBe(false);
    expect(replySignals).toHaveLength(1);
    const transcript = () => current.state.messages.map(message => message.text);
    expect(transcript()).toEqual(['Earlier reply', 'Check this', 'Original reply']);
    const settledReads = reads;
    await show('hidden');
    await show('visible');
    expect(reads).toBe(settledReads);
    await act(async () => {
      restoration.resolve();
      progress.resolve();
    });
    expect(transcript()).toEqual(['Earlier reply', 'Check this', 'Original reply']);
    expect(await readsDuring(4_000)).toBe(0);
  } finally {
    restoration.resolve();
    progress.resolve();
  }
});

it('shows the Send now mark of a waiting message when nothing else in the chat changed', async () => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  await pass(2_000);
  steerId = current.state.turnQueue?.items[0]?.messageId;
  assert.ok(steerId);
  await pass(4_000);
  expect(current.state.turnQueue?.steerId).toBe(steerId);
});

it('stops reading and listening after it unmounts', async () => {
  await render(true);
  await act(async () => root.unmount());
  const before = reads;
  await show('visible');
  await pass(10_000);
  expect(reads).toBe(before);
});

it('reads the open chat and the list once for a served change while the panel is closed', async () => {
  const { commands, report } = servedRows();
  await render(false, commands);
  expect(await readsDuring(10_000)).toBe(0);
  expect(listReads).toBe(0);
  await report(1);
  expect(reads).toBe(1);
  expect(listReads).toBe(1);
  expect(await readsDuring(10_000)).toBe(0);
  expect(listReads).toBe(1);
});

it('defers a pushed chat update through reopening until the model command releases the chat', async () => {
  const { commands, report } = servedRows();
  await render(false, commands);
  await act(async () => {
    current.onAction({ type: 'edit', value: ASSISTANT_MODEL_COMMAND });
    current.onAction({ type: 'send' });
  });
  const stored = server.repository.conversation(chatId, server.now());
  assert.ok(stored);
  server.repository.apply({ operation: 'local', conversationId: chatId, expectedRevision: stored.revision, messageId: randomUUID(), text: 'Stored elsewhere' }, server.now());
  const shown = () => current.state.messages.some(({ text }) => text === 'Stored elsewhere');
  const before = reads;
  await report(1);
  expect(reads).toBe(before);
  expect(await readsDuring(4_000)).toBe(0);
  expect(shown()).toBe(false);
  await show('hidden');
  expect(await readsDuring(4_000)).toBe(0);
  await show('visible');
  expect(reads).toBe(before);
  await render(true, commands);
  expect(reads).toBe(before);
  expect(await readsDuring(4_000)).toBe(0);
  expect(shown()).toBe(false);
  const outcome = heldRead = Promise.withResolvers<void>();
  await act(async () => { preference.reject(new Error('synthetic lost response')); });
  expect(reads - before).toBe(1);
  expect(await readsDuring(4_000)).toBe(0);
  expect(shown()).toBe(false);
  heldRead = undefined;
  await act(async () => { outcome.resolve(); });
  expect(reads - before).toBe(2);
  expect(shown()).toBe(true);
  expect(await readsDuring(10_000)).toBe(0);
  await render(false, commands);
  const idle = vi.spyOn(server.client, 'assistantConversation').mockRejectedValueOnce(new Error('offline'));
  await report(2);
  expect(idle).toHaveBeenCalledTimes(1);
  expect(await readsDuring(4_000)).toBe(0);
  expect(shown()).toBe(true);
});

it('catches up a pushed chat once when its closed controller aborts a held model read', async () => {
  const { client, history } = servedChat, { commands, rows, report } = servedRows();
  const controller = createAssistantController(client, { authority: server.profileId, commands }, historyFor(history, chatId));
  controller.showProgress(false);
  const stop = createChatReads({
    chatId, snapshot: controller.snapshot, subscribe: controller.subscribe, responsePending: controller.responsePending,
    timer: run => setTimeout(run, 2_000), read: signal => controller.followQueue(signal),
  })(false, rows);
  try {
    controller.action({ type: 'edit', value: ASSISTANT_MODEL_COMMAND });
    controller.action({ type: 'send' });
    expect(controller.responsePending()).toBe(true);
    const stored = server.repository.conversation(chatId, server.now());
    assert.ok(stored);
    server.repository.apply({ operation: 'local', conversationId: chatId, expectedRevision: stored.revision,
      messageId: randomUUID(), text: 'Stored while the command waited' }, server.now());
    const before = reads;
    await report(1);
    expect(reads).toBe(before);
    expect(await readsDuring(4_000)).toBe(0);
    await act(async () => { controller.abort(); });
    expect(controller.responsePending()).toBe(false);
    expect(reads - before).toBe(1);
    const settled = () => controller.snapshot().messages.map(message => message.text);
    expect(settled()).toEqual(['Stored while the command waited']);
    await act(async () => { preference.reject(new Error('synthetic late model refusal')); });
    expect(settled()).toEqual(['Stored while the command waited']);
    expect(await readsDuring(4_000)).toBe(0);
    expect(reads - before).toBe(1);
  } finally {
    stop();
    controller.retire();
  }
});

it('reads back the selected message after steering', async () => {
  await render(true);
  await act(async () => { await current.queue?.enqueue('Check this', 'ask', []); });
  const id = current.state.turnQueue?.items[0]?.messageId;
  assert.ok(id);
  await act(async () => { await current.queue?.steerQueued(id); });
  expect(current.state.turnQueue?.steerId).toBe(id);
});
