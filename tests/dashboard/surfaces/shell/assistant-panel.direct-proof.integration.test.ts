// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi } from 'vitest';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ChatGptAccountContext, type ChatGptAccountResource } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import type { AssistantM1RespondEnvelope, AssistantM1Request, AssistantReplyPart } from '../../../../src/models/dashboard/assistant.js';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it.each(['rebound success', 'accepted pending', 'cancel before storage', 'observed before failed read'] as const)('recovers direct proof without replay after %s', async mode => {
  await directProof(mode);
});

it.each(['unavailable', 'same account', 'replacement', 'cancel'] as const)('settles a refused text send with unresolved identity and %s', async mode => {
  await directProof(mode);
});

it.each(['return', 'replace'])('withholds an answer sent during unidentified usage until account verification (%s)', async mode => {
  await directProof('answer ' + mode);
});

it('follows a sending receipt after both immediate reads fail without a push', async () => {
  await directProof('sending receipt');
});

async function directProof(mode: string) {
  const server = assistantHistoryServer();
  const { repository, now, profileId } = server;
  const lifetime = new AbortController();
  const conversation = vi.fn(async (id: string) => ({ ...await server.client.assistantConversation(id), turnQueue: repository.queueView(id, now()) }));
  const reads: typeof server.client = { ...server.client, assistantConversation: conversation };
  const history = await createAssistantHistory(reads, sessionStorage, profileId, lifetime.signal);
  const chatId = history.chats.selectedId?.();
  assert.ok(chatId);
  const adapter = createSpreadsheetWiringAdapter(createDashboardClient({ baseUrl: 'http://localhost', fetchImpl: () => { throw Error('Unexpected request'); } }));
  const chat = createHubAssistantSession(chatId, adapter);
  const prompt = 'Show the selected rows';
  chat.draft.retain({ text: prompt, files: [] });
  const fixtureAccount = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
  assert.ok(fixtureAccount.state === 'connected');
  const connected = fixtureAccount;
  let resource: ChatGptAccountResource = { state: 'loaded', account: connected };
  const account = { ...assistantAccountPort(connected), getResource: () => resource };
  const snapshot = vi.spyOn(account, 'getSnapshot');
  const refusal = ['unavailable', 'same account', 'replacement', 'cancel'].includes(mode);
  const privateAnswer = mode.startsWith('answer ');
  const sending = mode === 'sending receipt';
  const response = Promise.withResolvers<AssistantM1RespondEnvelope>(), readback = Promise.withResolvers<never>();
  const respond = vi.fn((_input: AssistantM1Request, _signal?: AbortSignal) => response.promise);
  const queries = { ...server.client, assistantRespond: respond, assistantConversation: conversation };
  const toast = vi.fn(), navigation = vi.fn();
  let current!: ReturnType<typeof useAssistantController>;
  const refreshed = vi.fn();
  function Harness({ rebound, open }: { rebound: boolean; open: boolean }) {
    const notice = useSyncExternalStore(history.subscribe, history.notice);
    current = useAssistantController(queries, profileId, { chatId, history, panelOpen: open, toast: rebound ? refreshed : toast, onNavigation: navigation });
    return createElement(AssistantPanel, { served: current, draft: chat.draft, conversationPort: chat.conversationPort,
      history: { notice, onRetry: () => { void history.poll(); } } });
  }
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const show = (rebound: boolean, open = true) => act(async () => root.render(createElement(ChatGptAccountContext.Provider, { value: account },
    createElement(TooltipProvider, null, createElement(Harness, { rebound, open })))));
  const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  async function checkForeground() {
    await show(false, false);
    const closed = conversation.mock.calls.length;
    await tick();
    assert.equal(conversation.mock.calls.length, closed);
    await show(false);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      const hidden = conversation.mock.calls.length;
      await tick();
      assert.equal(conversation.mock.calls.length, hidden);
    } finally {
      visibility.mockRestore();
    }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  }
  async function refuse(input: AssistantM1Request, signal?: AbortSignal) {
    if (mode === 'cancel') {
      await act(async () => current.onAction({ type: 'cancel' }));
      assert.equal(signal?.aborted, true);
    }
    const reason = 'ASSISTANT_CONVERSATION_STALE', text = ERROR_CATALOG[reason].text;
    await act(async () => response.resolve({ kind: 'result', result: { state: 'no-reply', reason, turn: null, canRetry: false } }));
    assert.equal(current.state.turn.state, 'idle');
    const initialMessages = current.state.messages;
    assert.deepEqual(initialMessages, []);
    assert.equal(host.querySelectorAll('.hub-message.operator').length, 0);
    assert.ok(!host.textContent?.includes(text.split('.')[0]));
    assert.equal(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled, false);
    const count = conversation.mock.calls.length;
    await tick();
    assert.equal(conversation.mock.calls.length, count);
    if (mode !== 'unavailable') {
      const next = mode === 'replacement' ? { ...connected, email: 'replacement@example.test' } : connected;
      resource = { state: 'loaded', account: next };
      snapshot.mockReturnValue(next);
      await show(false);
    }
    assert.deepEqual(current.state.messages.map(row => row.text), mode === 'same account' ? [text] : []);
    assert.equal(host.textContent?.includes(text.split('.')[0]), mode === 'same account');
    assert.equal(host.querySelector('textarea')?.value, prompt);
    assert.equal(chat.draft.read().text, prompt);
    assert.equal(input.attachments, undefined);
    assert.deepEqual((await server.client.assistantConversation(input.conversationId)).messages, []);
    assert.deepEqual([respond.mock.calls.length, navigation.mock.calls.length, toast.mock.calls.length], [1, 0, 0]);
  }
  async function failReadAndRetryList() {
    reads.assistantHistory = async () => { throw Error('List unavailable'); };
    await act(async () => { await assert.rejects(history.poll(), /List unavailable/u); });
    await act(async () => { readback.reject(Error('Read failed')); });
    assert.match(host.textContent ?? '', /Could not load chat history/u);
    assert.ok(!host.textContent?.includes('Stored answer.'));
    assert.equal(current.state.turn.state, 'idle');
    await retryList();
  }
  async function retryList() {
    reads.assistantHistory = server.client.assistantHistory;
    const retry = [...host.querySelectorAll('button')].find(button => button.textContent === 'Retry' || button.getAttribute('aria-label') === 'Retry');
    assert.ok(retry);
    await act(async () => retry.click());
    assert.equal(history.notice(), '');
  }
  const cancelled = mode === 'cancel before storage', observed = mode === 'observed before failed read';
  const rebound = mode === 'rebound success';
  async function checkPending(envelope: Extract<AssistantM1RespondEnvelope, { kind: 'delivery' }>) {
    const held = vi.fn(() => readback.promise);
    if (observed) reads.assistantConversation = held;
    if (rebound) await show(true);
    else if (sending) {
      const failed = vi.fn(async () => { throw Error('Read unavailable'); });
      reads.assistantConversation = failed;
      await act(async () => response.resolve(envelope));
      assert.equal(failed.mock.calls.length, 2);
      assert.equal(history.sending(envelope.receipt.conversationId, envelope.receipt.messageId), false);
      assert.match(host.textContent ?? '', /It is unclear whether this finished/u);
      const blocked = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
      assert.ok(blocked?.disabled);
      await act(async () => blocked.click());
      assert.equal(respond.mock.calls.length, 1);
      reads.assistantConversation = conversation;
    } else if (!cancelled && !privateAnswer) await act(async () => { response.reject(Error('Response lost')); });
    if (observed) assert.equal(held.mock.calls.length, 1);
    else if (!rebound && !privateAnswer) {
      if (cancelled) await tick();
      assert.equal(current.state.turn.state, 'unknown');
      assert.equal(chat.draft.read().text, '');
      if (!sending) assert.ok(!host.querySelector('[aria-label="Retry"]'));
      assert.deepEqual(current.state.messages.map(row => row.text), [prompt]);
    }
  }
  async function checkAnswer() {
    if (privateAnswer) {
      assert.equal(current.state.turn.state, 'unknown');
      assert.deepEqual(current.state.messages.map(row => row.text), [prompt]);
      assert.ok(!host.textContent?.includes('Stored answer.'));
      const next = mode === 'answer replace' ? { ...connected, email: 'replacement@example.test' } : connected;
      resource = { state: 'loaded', account: next };
      snapshot.mockReturnValue(next);
      await show(false);
      if (mode === 'answer replace') {
        assert.deepEqual(current.state.messages.map(row => row.text), [prompt]);
        assert.ok(!host.textContent?.includes('Stored answer.'));
        assert.deepEqual([respond.mock.calls.length, navigation.mock.calls.length, toast.mock.calls.length], [1, 0, 0]);
        return;
      }
    }
    if (observed) await failReadAndRetryList();
    if (sending) {
      assert.match(host.textContent ?? '', /Could not load chat history/u);
      assert.ok(!host.textContent?.includes('Stored answer.'));
      await retryList();
    }
    assert.equal(current.state.turn.state, 'idle');
    assert.deepEqual(current.state.messages.map(row => row.text), [prompt, 'Stored answer.']);
    assert.match(host.textContent ?? '', /Stored answer\./u);
    assert.equal(chat.draft.read().text, '');
    const count = conversation.mock.calls.length;
    await tick();
    assert.equal(conversation.mock.calls.length, count);
    assert.equal(refreshed.mock.calls.length, 0);
    assert.deepEqual([respond.mock.calls.length, navigation.mock.calls.length, toast.mock.calls.length], [1, 0, 0]);
  }
  try {
    await show(false);
    if (refusal || privateAnswer) {
      const code = 'CHATGPT_USAGE_UNAVAILABLE', message = ERROR_CATALOG[code].text;
      const held = { state: 'unavailable', code, message } as const;
      resource = { state: 'failed', code, account: held };
      snapshot.mockReturnValue({ ...held, account: held });
      await show(false);
    }
    const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
    assert.ok(send);
    assert.equal(send.disabled, false);
    await act(async () => send.click());
    assert.equal(respond.mock.calls.length, 1);
    const [input, signal] = respond.mock.calls[0];
    assert.deepEqual([input.conversationId, input.message], [chatId, prompt]);
    if (refusal) return await refuse(input, signal);
    if (mode === 'accepted pending') await checkForeground();
    if (cancelled) {
      await act(async () => current.onAction({ type: 'cancel' }));
      assert.ok(signal);
      assert.equal(signal.aborted, true);
      await act(async () => { response.reject(Error('Request cancelled')); });
      assert.equal(current.state.turn.state, 'unknown');
      assert.deepEqual((await server.client.assistantConversation(chatId)).messages, []);
      await tick();
      assert.equal(chat.draft.read().text, prompt);
    }
    const accepted = repository.accept({ conversationId: input.conversationId, expectedRevision: input.expectedRevision, messageId: input.messageId,
      text: prompt, modelText: prompt, subjectRef: null, attachments: [], proposalAnswer: null, now: now() });
    assert.ok(accepted.state === 'accepted');
    const pending = await server.client.assistantConversation(chatId);
    assert.deepEqual(pending.messages.map(row => [row.id, row.delivery]), [[input.messageId, 'sending']]);
    await checkPending({ kind: 'delivery', acceptedTurn: accepted.acceptedTurn, usage: { state: 'pending' }, history: { state: 'observed' },
      receipt: { conversationId: chatId, messageId: input.messageId, ordinal: accepted.ordinal, delivery: 'sending', revision: pending.revision } });
    const parts: AssistantReplyPart[] = [{ kind: 'text', editId: crypto.randomUUID(), runs: [{ kind: 'plain', text: 'Stored answer.' }] }];
    const navigationTarget = { kind: 'page', page: 'explorer' } as const;
    const usage = { state: 'measured', callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
    const answerId = crypto.randomUUID();
    const revision = repository.settle(accepted, { delivery: 'answered', usage,
      reply: { id: answerId, kind: 'answer', parts, modelText: 'Stored answer.', navigation: navigationTarget } }, now());
    assert.ok(revision);
    if (rebound || privateAnswer) {
      assert.ok(signal);
      assert.equal(signal.aborted, false);
      await act(async () => response.resolve({ kind: 'result', result: { state: 'answered', reply: { acceptedTurn: accepted.acceptedTurn, usage, parts, navigation: navigationTarget } },
        receipt: { conversationId: chatId, messageId: input.messageId, ordinal: accepted.ordinal, delivery: 'answered', revision } }));
    } else {
      await tick();
      assert.equal(history.observedOutcome(chatId, input.messageId)?.id, answerId);
    }
    await checkAnswer();
  } finally {
    await act(async () => root.unmount());
    lifetime.abort();
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    server.close();
  }
}
