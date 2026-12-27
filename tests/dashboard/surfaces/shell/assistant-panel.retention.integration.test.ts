// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import type { AssistantQueries } from '../../../../src/dashboard/client/index.js';
import { ChatGptAccountContext } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import type { AssistantM1Request } from '../../../../src/models/dashboard/assistant.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { commandBindingFixture } from '../../../support/helpers/dashboard/run-wiring-logs-harness.js';
import { createRunJourneyWorld } from '../../../support/helpers/dashboard/run-journey-world.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

async function openChat() {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  assert.ok(client.assistantModelPreference && client.assistantHistory && client.assistantConversation && client.assistantHistoryWrite && client.assistantChangeTurn);
  const { profileId } = await client.assistantModelPreference();
  const lifetime = new AbortController();
  const history = await createAssistantHistory({
    assistantHistory: client.assistantHistory.bind(client),
    assistantConversation: client.assistantConversation.bind(client),
    assistantHistoryWrite: client.assistantHistoryWrite.bind(client),
  }, sessionStorage, profileId, lifetime.signal);
  const chatId = history.chats.selectedId?.();
  assert.ok(chatId);
  return { relay, client, profileId, lifetime, history, chatId, change: client.assistantChangeTurn.bind(client), conversation: client.assistantConversation.bind(client) };
}

it.each([
  'remount', 'refresh', 'switch', 'aborted history', 'late readback', 'explicit Retry', 'refresh before Retry',
  'held quota', 'late quota', 'actor replacement', 'direct refresh', 'direct quota', 'direct lost response', 'quota before Retry',
] as const)('retains the stored attachment once after %s', async mode => {
  const { relay, client, profileId, lifetime, history, chatId, change, conversation } = await openChat();
  const retry = mode.endsWith('Retry');
  const direct = retry || mode.startsWith('direct');
  const restricted = mode.includes('quota');
  const adapter = createSpreadsheetWiringAdapter(client);
  const session = createHubAssistantSession(chatId, adapter, { retainedDraft: history.draft(chatId) });
  const other = mode === 'switch' ? createHubAssistantSession((await history.chats.create()).id, adapter) : undefined;
  if (other) await history.chats.select?.(chatId);
  assert.ok(FIXTURE_CHATGPT_OCR_AVAILABLE.account.state === 'connected');
  const connected = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
  const account = assistantAccountPort(connected);
  const snapshot = vi.spyOn(account, 'getSnapshot');
  const { binding } = commandBindingFixture();
  let commands = binding;
  assert.ok(client.assistantStageAttachment);
  const staged = vi.fn(client.assistantStageAttachment.bind(client));
  const registered = vi.spyOn(session, 'register');
  const operations: string[] = [];
  const gate = Promise.withResolvers<void>();
  const attempts: AssistantM1Request[] = [];
  const stored: string[] = [];
  const observed = vi.spyOn(history, 'observe');
  const sends = vi.spyOn(session.draft, 'runSend');
  const retained = vi.spyOn(session.conversationPort, 'retain');
  let subscriptions = 0;
  const subscribe = session.conversationPort.subscribe;
  if (subscribe !== undefined) vi.spyOn(session.conversationPort, 'subscribe').mockImplementation(listener => {
    subscriptions++;
    const stop = subscribe(listener);
    return () => {
      subscriptions--;
      stop();
    };
  });
  let unavailable = mode === 'late readback' || mode === 'late quota';
  const queries: AssistantQueries = {
    ...client,
    assistantStageAttachment: staged,
    async assistantRespond(request, signal) {
      attempts.push(request);
      if (retry && attempts.length === 1) throw new Error('Connection lost before delivery');
      const result = await client.assistantRespond(request, signal);
      if (result.receipt) stored.push(result.receipt.messageId);
      if (!retry) await gate.promise;
      if (mode === 'direct lost response') throw new Error('Response lost after acceptance');
      return result;
    },
    async assistantConversation(id, signal) {
      if (unavailable) throw new Error('Readback unavailable');
      return conversation(id, signal);
    },
    async assistantChangeTurn(operation, signal) {
      operations.push(operation.operation);
      if (operation.operation === 'enqueue') attempts.push(operation.request);
      const result = await change(operation, signal);
      if (operation.operation === 'enqueue' && result.state === 'updated') stored.push(operation.request.messageId);
      await gate.promise;
      if (unavailable) throw new Error('Acknowledgement lost');
      return result;
    },
  };
  if (direct) delete queries.assistantChangeTurn;
  let turn: string | undefined;
  let controller!: ReturnType<typeof useAssistantController>;
  function Harness({ current, version, open }: { current: typeof session; version: number; open: boolean }) {
    const id = current.conversationPort.initial().id;
    const served = useAssistantController(queries, profileId, { history, chatId: id, readModels: open, commands: mode === 'actor replacement' ? commands : undefined });
    controller = served;
    turn = served.state.turn.state;
    return createElement(AssistantPanel, { key: id + version, served, draft: current.draft,
      conversationPort: current.conversationPort, onRegisterSpreadsheet: current.register, onAttachFile: file => file ? current.attach(file) : Promise.resolve(null) });
  }
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const show = (current = session, version = 1, open = false) => act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: account },
    createElement(TooltipProvider, null, createElement(Harness, { current, version, open })))));
  async function refresh(planUsage: 'enabled' | 'limit-reached' = 'enabled') {
    const before = account.getSnapshot();
    snapshot.mockReturnValue({ ...connected, planUsage });
    await show();
    assert.notEqual(account.getSnapshot(), before);
    assert.equal(account.getSnapshot().state, 'connected');
    assert.equal(controller.canCompose, planUsage === 'enabled');
  }
  async function switchChats() {
    if (other) {
      const id = other.conversationPort.initial().id;
      await history.chats.select?.(id);
      await show(other);
      assert.equal(subscriptions, 0);
      assert.equal(history.chats.selectedId?.(), id);
      assert.equal(host.querySelector('textarea')?.value, '');
      await history.refresh(chatId);
      await history.chats.select?.(chatId);
      await show();
      assert.equal(history.chats.selectedId?.(), chatId);
    }
  }
  async function settleQueue() {
    await relay.waitFor(() => stored[0], 'a confirmed queue write');
    if (mode === 'refresh') await refresh();
    if (mode === 'held quota') await refresh('limit-reached');
    if (mode === 'actor replacement') {
      commands = { ...binding, scope: { ...binding.scope, actorId: 'replacement' } };
      await show();
    }
    await switchChats();
    if (mode === 'remount' || mode === 'held quota') await show(session, 2);
    assert.equal(session.conversationPort.initial().files.length, 0);
    assert.equal(host.querySelector('textarea')?.value, 'Read this note');
    if (mode === 'aborted history') lifetime.abort();
    const sending = sends.mock.results[0];
    assert.ok(sending?.type === 'return');
    await act(async () => {
      gate.resolve();
      await sending.value;
    });
    if (unavailable) {
      assert.equal(attempts.length, 1);
      assert.equal(session.conversationPort.initial().files.length, 0);
      assert.equal(session.draft.read().files.length, 1);
      if (mode === 'late quota') await refresh('limit-reached');
      unavailable = false;
      observed.mockClear();
      await show(session, 1, true);
      await relay.waitFor(() => observed.mock.calls[0], 'the follow-up conversation read');
    }
  }
  async function settleDirect() {
    if (!retry) {
      await relay.waitFor(() => stored[0], 'the accepted direct message');
      assert.equal(turn, 'waiting');
      assert.equal(session.conversationPort.initial().files.length, 0);
      const messages = controller.state.messages;
      await refresh(restricted ? 'limit-reached' : 'enabled');
      await act(async () => { gate.resolve(); });
      await relay.waitFor(() => turn !== 'waiting' ? true : undefined, 'the direct receipt');
      assert.equal(turn, 'idle');
      assert.deepEqual(controller.state.messages, messages);
      return;
    }
    await relay.waitFor(() => turn === 'failed' ? true : undefined, 'the failed direct turn');
    assert.equal(attempts.length, 1);
    assert.equal(session.draft.read().files.length, 1);
    assert.equal(session.conversationPort.initial().files.length, 0);
    if (mode === 'refresh before Retry') await refresh();
    if (mode === 'quota before Retry') {
      const previous = controller;
      await refresh('limit-reached');
      const file = { name: 'quota.txt', bytes: new Uint8Array([1]), mediaType: 'text/plain' };
      await assert.rejects(previous.stageAttachment(file));
      await assert.rejects(controller.stageAttachment(file));
      await act(async () => {
        previous.onAction({ type: 'retry' });
        controller.onAction({ type: 'retry' });
      });
      assert.equal(attempts.length, 1);
      await refresh();
    }
    assert.equal(turn, 'failed');
    await relay.press(() => host, /^Retry$/u);
    await relay.waitFor(() => attempts.length === 2 && turn !== 'waiting' ? true : undefined, 'the completed retry');
    assert.equal(turn, 'idle');
    assert.deepEqual(attempts[1], attempts[0]);
  }
  async function verifyStoredSend() {
    if (mode !== 'actor replacement' && mode !== 'aborted history') {
      const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
      const form = host.querySelector<HTMLFormElement>('form[aria-label="Message composer"]');
      assert.ok(form);
      await act(async () => {
        if (send) send.click();
        else form.requestSubmit();
      });
    }
    assert.equal(sends.mock.calls.length, 1);
    assert.equal(staged.mock.calls.length, 1);
    assert.equal(registered.mock.calls.length, 0);
    assert.deepEqual(operations, direct ? [] : ['enqueue']);
    assert.equal(attempts.length, retry ? 2 : 1);
    const [request] = attempts;
    assert.ok(request?.attachments?.length === 1);
    assert.equal(request.conversationId, chatId);
    assert.deepEqual(stored, [request.messageId]);
    const view = await conversation(chatId);
    const queued = view.turnQueue?.items ?? [];
    const rows = [...view.messages.filter(row => row.id === request.messageId), ...queued.filter(row => row.messageId === request.messageId)];
    const associations = view.messages.flatMap(row => row.attachments);
    assert.deepEqual(associations, [{ id: request.attachments[0], name: 'note.txt' }]);
    assert.deepEqual(rows.map(row => row.attachments), [[{ id: request.attachments[0], name: 'note.txt' }]]);
    assert.equal(stored.length, 1);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  }
  async function verifyDraft() {
    if (mode === 'aborted history' || mode === 'actor replacement') {
      assert.equal(session.conversationPort.initial().files.length, 0);
      assert.equal(retained.mock.calls.length, 0);
      assert.equal(session.draft.read().files.length, 1);
      assert.equal(host.querySelector('textarea')?.value, 'Read this note');
      assert.equal(attempts.length, 1);
      return;
    }
    assert.deepEqual(session.conversationPort.initial().files.map(file => file.name), ['note.txt']);
    assert.equal(session.draft.read().files.length, 0);
    assert.equal(host.querySelector('textarea')?.value, '');
    assert.equal(retained.mock.calls.length, 1);
    assert.equal(subscriptions, 1);
    if (restricted && !retry) {
      assert.equal(controller.canCompose, false);
      await refresh();
    }
    if (other) assert.deepEqual(other.conversationPort.initial().files, []);
  }
  try {
    await show();
    await refresh();
    assert.equal(account.getSnapshot().state, 'connected');
    const input = host.querySelector<HTMLInputElement>('input[type="file"]');
    const box = host.querySelector('textarea');
    assert.ok(input && box);
    Object.defineProperty(input, 'files', { value: [new File(['Synthetic note'], 'note.txt')] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, 'Read this note');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await relay.press(() => host, /^Send message$/u);
    if (direct) await settleDirect();
    else await settleQueue();
    await verifyDraft();
    await verifyStoredSend();
  } finally {
    gate.resolve();
    await act(async () => root.unmount());
    snapshot.mockRestore();
    lifetime.abort();
    host.remove();
  }
  assert.equal(subscriptions, 0);
});
