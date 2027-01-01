import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { it, vi } from 'vitest';
import { createDashboardClient } from '../../../../../src/dashboard/client/index.js';
import { TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { useAssistantController } from '../../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createAssistantHistory, type AssistantHistory } from '../../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { replyText } from '../../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js';
import { ChatGptAccountContext, createServedChatGptAccountPort } from '../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { AssistantPanel } from '../../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { createSessionDraft } from '../../../../../src/dashboard/surfaces/shell/composer-model.js';
import { ASSISTANT_PROVIDER_EFFORTS } from '../../../../../src/models/config/assistant-model-preference.js';
import { AssistantHistoryOperationSchema, AssistantTurnOperationResultSchema, AssistantTurnOperationSchema } from '../../../../../src/models/dashboard/assistant.js';
import { AssistantTransportRequestSchema, withServedAssistant, type ServedAssistantFixture } from '../../../../support/helpers/backend/served-assistant.js';
import { completedResponseStream } from '../../../../support/helpers/chatgpt-response-stream.js';
import { withScopedDom } from './compose.assistant-dom.js';

const prompt = 'What is the sample color?';
const answer = 'The sample is violet.';
const draft = 'What is the sample shape?';

function interruptedClient({ origin, originalFetch }: ServedAssistantFixture) {
  const writes: string[] = [];
  const historyWrites: string[] = [];
  const failedReads: string[] = [];
  const recoveredReads: string[] = [];
  let accepted: { conversationId: string; messageId: string } | undefined;
  let offline = true;
  const client = createDashboardClient({ baseUrl: origin, async fetchImpl(input, init) {
    const { pathname } = new URL(input);
    if (init?.method === 'POST' && pathname === '/api/v1/assistant/history') {
      assert.ok(typeof init.body === 'string');
      historyWrites.push(AssistantHistoryOperationSchema.parse(JSON.parse(init.body)).operation);
    }
    if (init?.method === 'POST' && ['/api/v1/assistant/turns', '/api/v1/assistant/respond', '/api/v1/commands'].includes(pathname)) {
      writes.push(pathname);
    }
    if (accepted && pathname.startsWith('/api/v1/assistant/conversations/')) {
      if (offline) {
        failedReads.push(pathname);
        throw new TypeError('Synthetic conversation read unavailable');
      }
      recoveredReads.push(pathname);
    }
    const response = await originalFetch(input, init);
    if (pathname !== '/api/v1/assistant/turns') return response;
    assert.equal(writes.length, 1);
    assert.ok(typeof init?.body === 'string');
    const operation = AssistantTurnOperationSchema.parse(JSON.parse(init.body));
    assert.ok(operation.operation === 'enqueue');
    assert.equal(operation.request.message, prompt);
    assert.equal(AssistantTurnOperationResultSchema.parse(await response.json()).state, 'updated');
    accepted = operation.request;
    throw new TypeError('Synthetic lost enqueue acknowledgement');
  } });
  return { client, writes, historyWrites, failedReads, recoveredReads, accepted: () => accepted, restore: () => { offline = false; } };
}

async function waitFor(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {});
    check();
  }, { timeout: 30_000, interval: 50 });
}

async function typeMessage(field: HTMLTextAreaElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.bind(field);
  assert.ok(setValue);
  await act(async () => {
    field.focus();
    try {
      setValue(text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keyup', { key: text.at(-1), bubbles: true }));
    } finally {
      field.blur();
    }
  });
  assert.equal(field.value, text);
}

type Traffic = ReturnType<typeof interruptedClient>;
type Recovery = { fixture: ServedAssistantFixture; traffic: Traffic; history: AssistantHistory; chatId: string };

function assertStoredReply({ fixture: { context, clock }, traffic, chatId }: Recovery) {
  const accepted = traffic.accepted();
  const chat = context.database.authority.assistantHistory.conversation(chatId, clock.now().toISOString());
  assert.ok(accepted && chat);
  assert.equal(accepted.conversationId, chatId);
  assert.deepEqual(chat.messages.map(row => [row.role, replyText(row.payload.parts)]), [['operator', prompt], ['assistant', answer]]);
  const [turn, reply] = chat.messages;
  assert.equal(turn?.id, accepted.messageId);
  assert.equal(turn?.delivery, 'answered');
  const record = reply?.payload.recording;
  assert.ok(record?.kind === 'reply');
  assert.equal(record.acceptedMessageId, accepted.messageId);
  return [turn?.id, reply?.id];
}

function assertNoReplay({ fixture: { context, clock, transport }, traffic, chatId }: Recovery) {
  assert.deepEqual(traffic.writes, ['/api/v1/assistant/turns']);
  assert.deepEqual(traffic.historyWrites, ['create', 'draft', 'draft']);
  assert.equal(transport.calls.filter(call => call.url.endsWith('/responses')).length, 1);
  const queue = context.database.authority.assistantHistory.queueView(chatId, clock.now().toISOString());
  assert.ok(queue);
  assert.equal(queue.activeId, null);
  assert.deepEqual(queue.items, []);
}

async function exercisePanel(root: HTMLElement, recovery: Recovery) {
  const { fixture: { context, clock }, traffic, history, chatId } = recovery;
  const stored = () => context.database.authority.assistantHistory.conversation(chatId, clock.now().toISOString());
  const path = `/api/v1/assistant/conversations/${chatId}`;
  const host = root.querySelector('#hub-panel-assistant');
  assert.ok(host);
  const field = host.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
  const log = host.querySelector('[role="log"]');
  assert.ok(field && send && log);
  Object.assign(field, { attachEvent: field.addEventListener.bind(field), detachEvent: field.removeEventListener.bind(field) });
  await waitFor(() => assert.equal(field.disabled, false));
  await typeMessage(field, prompt);
  await waitFor(() => assert.equal(stored()?.composer, prompt));
  assert.equal(send.disabled, false);
  await act(async () => send.click());
  const notice = () => host.querySelector('[data-notice]')?.textContent;
  await waitFor(() => assert.match(notice() ?? '', /unclear whether this finished/u));
  assert.deepEqual(traffic.failedReads, [path]);
  assert.equal(field.value, prompt);
  assert.equal(log.textContent?.includes(answer), false);
  await typeMessage(field, draft);
  await waitFor(() => {
    const current = stored();
    assert.ok(current);
    assert.equal(current.composer, draft);
    assert.equal(current.messages.length, 2);
  });
  const messageIds = assertStoredReply(recovery);

  traffic.restore();
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => assert.ok(log.textContent?.includes(answer)));
  assert.deepEqual(traffic.recoveredReads, [path]);
  assert.equal(notice(), undefined);
  assert.equal(field.value, draft);
  assert.ok(host.querySelector('textarea[name="message"]') === field);
  assert.equal(history.chats.selectedId?.(), chatId);
  assert.deepEqual([...log.querySelectorAll('.hub-message.operator')].map(node => node.textContent), [prompt]);
  assert.deepEqual([...log.querySelectorAll('.reply-text')].map(node => node.textContent), [answer]);
  assert.equal(stored()?.composer, draft);
  assert.deepEqual(stored()?.messages.map(row => row.id), messageIds);
  assertNoReplay(recovery);
}

async function proveRecovery(fixture: ServedAssistantFixture) {
  const { context, clock, transport } = fixture;
  const traffic = interruptedClient(fixture);
  const { client } = traffic;
  const assistantHistory = client.assistantHistory?.bind(client);
  const assistantConversation = client.assistantConversation?.bind(client);
  const assistantHistoryWrite = client.assistantHistoryWrite?.bind(client);
  assert.ok(assistantHistory && assistantConversation && assistantHistoryWrite);
  const profileId = context.admission.profileBinding.profileId;
  const abort = new AbortController();
  const account = createServedChatGptAccountPort(client, { nowMs: () => clock.nowMs() });
  try {
    const history = await createAssistantHistory({ assistantHistory, assistantConversation, assistantHistoryWrite },
      { getItem: () => null, removeItem() {} }, profileId, abort.signal);
    const assistantModelPreference = client.assistantModelPreference?.bind(client);
    assert.ok(assistantModelPreference);
    const { preference } = await assistantModelPreference(abort.signal);
    const chatId = history.chats.selectedId?.();
    assert.ok(chatId);
    const conversationPort = { initial: () => ({ id: chatId, title: 'New chat', files: [] }) };
    const savedDraft = history.draft(chatId);
    const composer = createSessionDraft(savedDraft.read(), savedDraft.retain.bind(savedDraft));
    function Chat() {
      const served = useAssistantController(client, profileId, { chatId, history, shellMounted: false });
      return createElement(AssistantPanel, { served, conversationPort, draft: composer, history: { modelPreference: preference } });
    }
    transport.setResponse(init => {
      assert.ok(typeof init.body === 'string');
      const request = AssistantTransportRequestSchema.parse(JSON.parse(init.body));
      assert.equal(request.model, preference.slug);
      assert.equal(request.reasoning.effort, ASSISTANT_PROVIDER_EFFORTS[preference.effort]);
      assert.ok(JSON.stringify(request.input).includes(prompt));
      const output = [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer }] }];
      return new Response(completedResponseStream(output, preference.slug, 'resp_recovered'), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    await withScopedDom({ html: '<!doctype html><div id="root"></div>', url: fixture.origin, resizeObserver: true },
      () => createElement(DashboardClientProvider, { client,
        children: createElement(ChatGptAccountContext.Provider, { value: account,
          children: createElement(TooltipProvider, null, createElement(Chat)) }) }),
      ({ host }) => exercisePanel(host, { fixture, traffic, history, chatId }));
  } finally {
    abort.abort();
    account.dispose();
  }
}

it('recovers one queued answer after a lost acknowledgement and failed read while keeping the new draft', async () => {
  await withServedAssistant(proveRecovery);
});
