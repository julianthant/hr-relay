// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { createSessionDraft } from '../../../../src/dashboard/surfaces/shell/composer-model.js';
import { PersonPreferencesContext } from '../../../../src/dashboard/lib/person-preferences.js';
import { createPersonPreferences } from '../../../../src/dashboard/state/person-preferences-model.js';
import { NEUTRAL_PERSON_PREFERENCES } from '../../../../src/models/config/person-preferences.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { ChatNotice, QueueCard } from '../../../../src/dashboard/surfaces/shell/assistant-thread.js';
import { assistantHistoryServer } from '../../../support/helpers/dashboard/assistant-history-server.js';
import { assistantAccountPort } from '../../../support/fixtures/dashboard/assistant-story-fixtures.js';
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from '../../../support/fixtures/dashboard/fixture-chatgpt-account.js';
import { createAssistantHistory } from '../../../../src/dashboard/surfaces/assistant/assistant-history-model.js';
import { ChatGptAccountContext, type ChatGptAccountSnapshot } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import { ERROR_CATALOG } from '../../../../src/models/failures/error-catalog.js';
import { ASSISTANT_DEFAULT_MODEL, ASSISTANT_DEFAULT_EFFORT, type AssistantTurnOperation, type AssistantTurnQueue } from '../../../../src/models/dashboard/assistant.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const FIRST = { messageId: '10000000-0000-4000-8000-000000000001', message: 'Show me the open requests.', attachments: [] };
const SECOND = { messageId: '10000000-0000-4000-8000-000000000002', message: 'Then read this file.', attachments: [{ id: '20000000-0000-4000-8000-000000000001', name: 'requests.pdf' }] };
const conversationPort = { initial: () => ({ id: 'chat', title: 'New chat', files: [] }) };
const client = resultClient({ async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); } });
let root: Root | undefined;

beforeEach(() => { vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver); });
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function mountQueue(historyNotice?: string) {
  const editQueued = vi.fn(async (_messageId: string, _message: string, _revision: number) => {});
  const removeQueued = vi.fn(async (_messageId: string) => {});
  const steerQueued = vi.fn(async (_messageId: string) => {});
  const enqueue = vi.fn(async (_message: string, _approvalMode: string) => {});
  const preferences = createPersonPreferences('preview', { ...NEUTRAL_PERSON_PREFERENCES, assistantFullAccess: true });
  const allowFullAccess = (enabled: boolean) => act(async () => { await preferences.change({ 'preferences.assistantFullAccess': { set: enabled } }); });
  const draft = createSessionDraft('Not sent yet');
  function Harness({ items }: { items: AssistantTurnQueue['items'] }) {
    const served = useAssistantController(client, 'profile', { shellMounted: false });
    return createElement(AssistantPanel, { conversationPort, draft, history: { notice: historyNotice, modelPreference: { slug: 'gpt-6.1-sol', effort: 'medium' } }, served: {
      ...served, canCompose: true, onAction() {},
      state: { ...served.state, messages: [{ id: 'active', role: 'operator', text: 'What changed today?' }], turnQueue: { revision: items[0] === FIRST ? 1 : 2, activeId: 'active', items } },
      queue: { displayedRevision: () => 1, unresolved: () => undefined, enqueue, editQueued, removeQueued, steerQueued, stopTurn: async () => {} },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  const show = (items: AssistantTurnQueue['items']) => act(async () => {
    mounted.render(createElement(PersonPreferencesContext.Provider, { value: preferences }, createElement(TooltipProvider, null, createElement(Harness, { items }))));
  });
  await show([FIRST, SECOND]);
  const press = (label: string, index = 0) => act(async () => {
    const button = host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)[index]
      ?? [...host.querySelectorAll('button')].find(({ textContent }) => textContent === label);
    assert.ok(button, `${label} button ${index}`);
    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    button.click();
  });
  const type = (text: string) => act(async () => {
    const textarea = host.querySelector('textarea');
    assert.ok(textarea);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const rows = () => [...host.querySelectorAll('[data-assistant-queued] li')].map(row => row.textContent);
  const pickFullAccess = async () => {
    await press('Ask before every action');
    const choice = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent?.startsWith('Full access'));
    assert.ok(choice);
    await act(async () => choice.click());
    assert.ok(host.querySelector('button[aria-label="Full access"]'));
  };
  return { host, show, press, type, rows, pickFullAccess, allowFullAccess, editQueued, removeQueued, steerQueued, enqueue, box: () => host.querySelector('textarea') };
}

it('lists queued messages in sending order above the notice and the composer, without files', async () => {
  const panel = await mountQueue('Message not sent.');
  assert.deepEqual(panel.rows(), [FIRST.message, SECOND.message]);
  const card = panel.host.querySelector('[data-assistant-queued]');
  const notice = panel.host.querySelector('.hub-chat-notice');
  const box = panel.box();
  assert.ok(card && notice && box);
  assert.equal(card.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(notice.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING);
  assert.doesNotMatch(panel.host.querySelector('[role="log"]')?.textContent ?? '', /open requests/u);
  assert.doesNotMatch(panel.host.textContent ?? '', /requests\.pdf/u);
});

it.each([
  ['a queued message', '.hub-queue li>span', 200, FIRST.message],
  ['a queued message that fits', '.hub-queue li>span', 100, undefined],
  ['the notice', '.hub-chat-notice-copy', 200, 'Chat not saved. Sending is paused.'],
  ['a notice that fits', '.hub-chat-notice-copy', 100, undefined],
])('shows the whole text on hover only where it is cut off: %s', async (_, selector, width, label) => {
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => mounted.render(createElement(TooltipProvider, null,
    createElement(QueueCard, { items: [FIRST], disabled: false, onEdit() {}, onRemove() {} }),
    createElement(ChatNotice, { notice: { title: 'Chat not saved', detail: 'Sending is paused.', live: 'status' } }))));
  const text = host.querySelector<HTMLElement>(selector);
  assert.ok(text);
  text.style.overflowX = 'hidden';
  Object.defineProperty(text, 'clientWidth', { value: 100 });
  Object.defineProperty(text, 'scrollWidth', { value: width });
  vi.useFakeTimers();
  try {
    await act(async () => { text.dispatchEvent(new MouseEvent('pointermove', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    assert.equal(document.querySelector('[role="tooltip"]')?.textContent, label);
    assert.equal(text.hasAttribute('title'), false);
  } finally { vi.useRealTimers(); }
});

it('saves an edited message in its place and brings the unsent draft back', async () => {
  const panel = await mountQueue();
  await panel.press('Edit', 1);
  assert.equal(panel.box()?.value, SECOND.message);
  assert.deepEqual(panel.rows(), [FIRST.message]);
  assert.match(panel.host.textContent ?? '', /requests\.pdf/u);
  await panel.type('Read this file first.');
  await panel.press('Save message');
  assert.deepEqual(panel.editQueued.mock.calls, [[SECOND.messageId, 'Read this file first.', 1]]);
  assert.equal(panel.box()?.value, 'Not sent yet');
  assert.ok(document.activeElement === panel.box());
});

it('leaves the queued message unchanged when editing is cancelled', async () => {
  const panel = await mountQueue();
  await panel.press('Edit');
  await panel.type('Something else');
  await act(async () => { panel.box()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  assert.equal(panel.editQueued.mock.calls.length, 0);
  assert.deepEqual(panel.rows(), [FIRST.message, SECOND.message]);
  assert.equal(panel.box()?.value, 'Not sent yet');
});

it.each(['Save message', 'Cancel'])('keeps the approval choice of the box after an edit: %s', async finish => {
  const panel = await mountQueue();
  await panel.pickFullAccess();
  await panel.press('Edit');
  await panel.press(finish);
  assert.ok(panel.host.querySelector('button[aria-label="Full access"]'));
});

it.each(['Save message', 'Cancel', 'original sent'])('asks again after an edit when Full access was withdrawn meanwhile: %s', async finish => {
  const panel = await mountQueue();
  await panel.pickFullAccess();
  await panel.press('Edit');
  await panel.allowFullAccess(false);
  await panel.allowFullAccess(true);
  if (finish === 'original sent') await panel.show([SECOND]);
  else await panel.press(finish);
  assert.ok(panel.host.querySelector('button[aria-label="Ask before every action"]'));
  assert.equal(panel.host.querySelector('button[aria-label="Full access"]') === null, true);
});

it('says the original left with its files and sends changed text as a new message', async () => {
  const panel = await mountQueue();
  await panel.press('Edit', 1);
  await panel.type('Show me the closed requests.');
  await panel.show([FIRST]);
  assert.equal(panel.box()?.value, 'Show me the closed requests.');
  assert.equal(panel.host.querySelector('.hub-queue-left')?.textContent, 'Original already left the queue. requests.pdf is not attached.');
  await panel.press('Send message');
  assert.equal(panel.editQueued.mock.calls.length, 0);
  assert.equal(panel.enqueue.mock.calls[0]?.[0], 'Show me the closed requests.');
});

it('closes an unchanged edit when the original is sent', async () => {
  const panel = await mountQueue();
  await panel.press('Edit');
  await panel.show([SECOND]);
  assert.equal(panel.box()?.value, 'Not sent yet');
});

it('steers the selected message without replacing the draft', async () => {
  const panel = await mountQueue();
  await panel.press('Steer', 1);
  assert.deepEqual(panel.steerQueued.mock.calls, [[SECOND.messageId]]);
  assert.equal(panel.box()?.value, 'Not sent yet');
  assert.ok(document.activeElement === panel.box());
});

it('asks before every action for a changed message whose original left under Full access', async () => {
  const panel = await mountQueue();
  await panel.pickFullAccess();
  await panel.press('Edit');
  await panel.type('Read the next row.');
  await panel.show([SECOND]);
  await panel.press('Send message');
  assert.equal(panel.enqueue.mock.calls[0]?.[1], 'ask');
});

it('removes one message and returns to the composer', async () => {
  const panel = await mountQueue();
  await panel.press('Remove', 1);
  assert.deepEqual(panel.removeQueued.mock.calls, [[SECOND.messageId]]);
  assert.ok(document.activeElement === panel.box());
});

it.each([{ steer: false, names: ['Edit', 'Remove'] }, { steer: true, names: ['Edit', 'Steer', 'Remove'] }])('offers Steer only with a function for it: $steer', async ({ steer, names }) => {
  const onSteer = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => mounted.render(createElement(TooltipProvider, null,
    createElement(QueueCard, { items: [FIRST], disabled: false, onEdit() {}, onRemove() {}, ...(steer ? { onSteer } : {}) }))));
  assert.deepEqual([...host.querySelectorAll('button')].map(button => button.getAttribute('aria-label')), names);
  host.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')?.click();
  assert.equal(onSteer.mock.calls.length, steer ? 1 : 0);
});

it('keeps each unfinished queued edit separate from the composer and other messages', async () => {
  const panel = await mountQueue();
  await panel.press('Edit');
  await panel.type('First revision');
  await panel.press('Edit');
  assert.equal(panel.box()?.value, SECOND.message);
  await panel.type('Second revision');
  await panel.press('Edit');
  assert.equal(panel.box()?.value, 'First revision');
  await panel.press('Cancel');
  assert.equal(panel.box()?.value, 'Not sent yet');
  await panel.press('Edit', 1);
  assert.equal(panel.box()?.value, 'Second revision');
  await panel.press('Save message');
  assert.deepEqual(panel.editQueued.mock.calls, [[SECOND.messageId, 'Second revision', 1]]);
  await panel.press('Edit');
  assert.equal(panel.box()?.value, FIRST.message);
});

it.each(['open', 'parked'])('preserves the %s edit until a second save against the same refreshed message', async state => {
  const panel = await mountQueue();
  await panel.press('Edit');
  await panel.type('My revision');
  if (state === 'parked') await panel.press('Edit');
  await panel.show([{ ...FIRST, message: 'Other revision' }, SECOND]);
  if (state === 'parked') await panel.press('Edit');
  const editNotice = () => panel.host.querySelector('.hub-composer-wrap > .hub-chat-notice[role="status"]')?.textContent;
  for (const message of ['Other revision', 'Another change']) {
    await panel.show([{ ...FIRST, message }, SECOND]);
    assert.equal(panel.host.querySelector('[data-notice] .hub-chat-notice-copy')?.textContent?.trim(), 'Connect ChatGPT to use the assistant.');
    assert.equal(editNotice(), 'Changed in another window');
    await panel.press('Save message');
    assert.equal(panel.editQueued.mock.calls.length, 0);
    assert.equal(panel.box()?.value, 'My revision');
    assert.equal(editNotice(), 'Changed in another window');
  }
  const save = Promise.withResolvers<void>();
  panel.editQueued.mockImplementationOnce(() => save.promise);
  await panel.press('Save message');
  assert.deepEqual(panel.editQueued.mock.calls, [[FIRST.messageId, 'My revision', 2]]);
  assert.equal(panel.box()?.readOnly, true);
  await act(async () => { panel.box()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })); });
  assert.equal(panel.box()?.value, 'My revision');
  await act(async () => save.resolve());
  assert.equal(panel.box()?.value, 'Not sent yet');
  assert.equal(panel.box()?.readOnly, false);
});

it.each(['unchanged', 'edited back', 'quota lost', 'plan disabled'])('holds an accepted edit that left the queue until identity recovers (%s)', async mode => {
  const server = assistantHistoryServer();
  const { repository, now, profileId } = server;
  const gate = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const preference = { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } as const;
  const operations: AssistantTurnOperation[] = [];
  const queries = {
    ...client, ...server.client,
    async assistantConversation(id: string) {
      return { ...await server.client.assistantConversation(id), turnQueue: repository.queueView(id, now()) };
    },
    async assistantChangeTurn(operation: AssistantTurnOperation) {
      operations.push(operation);
      assert.ok(operation.operation === 'enqueue' || operation.operation === 'remove');
      repository.changeQueue(operation, now(), preference);
      if (operation.operation === 'enqueue') await gate.promise;
      return { state: 'updated' as const };
    },
  };
  try {
    const history = await createAssistantHistory(queries, sessionStorage, profileId, lifetime.signal);
    const chatId = history.chats.selectedId?.() ?? assert.fail();
    const request = { conversationId: chatId, expectedRevision: history.revision(chatId), messageId: FIRST.messageId, message: FIRST.message, approvalMode: 'ask' as const };
    repository.changeQueue({ operation: 'enqueue', request, expectedQueueRevision: 0 }, now(), preference);
    await history.refresh(chatId);
    const connected = FIXTURE_CHATGPT_OCR_AVAILABLE.account;
    assert.ok(connected.state === 'connected');
    let snapshot: ChatGptAccountSnapshot = connected;
    const code = 'CHATGPT_USAGE_UNAVAILABLE' as const, message = ERROR_CATALOG[code].text;
    const port = { ...assistantAccountPort(connected), getSnapshot: () => snapshot,
      getResource: () => snapshot.state === 'unavailable' ? { state: 'failed' as const, code, account: snapshot.account } : { state: 'loaded' as const, account: connected } };
    const conversationPort = { initial: () => ({ id: chatId, title: 'New chat', files: [] }) };
    const draft = createSessionDraft('Separate draft');
    const sends = vi.spyOn(draft, 'runSend');
    let controller!: ReturnType<typeof useAssistantController>;
    function Harness() {
      controller = useAssistantController(queries, profileId, { history, chatId, readModels: false });
      return createElement(AssistantPanel, { served: controller, conversationPort, draft });
    }
    const host = document.body.appendChild(document.createElement('div'));
    const mounted = createRoot(host);
    root = mounted;
    const show = () => act(async () => mounted.render(createElement(ChatGptAccountContext.Provider, { value: port }, createElement(TooltipProvider, null, createElement(Harness)))));
    const press = (name: string) => act(async () => {
      const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
      assert.ok(button && !button.disabled);
      button.click();
    });
    const edit = (text: string) => act(async () => {
      const box = host.querySelector('textarea');
      assert.ok(box);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await show();
    await press('Edit');
    await edit('Check totals');
    await act(async () => { await controller.queue?.removeQueued(FIRST.messageId); });
    assert.match(host.textContent ?? '', /Original already left the queue/u);
    async function checkDisabledEdit() {
      assert.equal(controller.canCompose, false);
      const send = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
      assert.ok(send?.form && send.disabled);
      await act(async () => send.form?.requestSubmit());
      const cancel = [...host.querySelectorAll('button')].find(button => button.textContent === 'Cancel');
      assert.ok(cancel && !cancel.disabled);
      await act(async () => cancel.click());
      assert.equal(host.querySelector('textarea')?.value, 'Separate draft');
      assert.equal(sends.mock.calls.length, 0);
      assert.deepEqual(operations.map(operation => operation.operation), ['remove']);
      assert.deepEqual(repository.queueView(chatId, now())?.items, []);
      assert.deepEqual(repository.conversation(chatId, now())?.messages, []);
    }
    if (mode === 'quota lost' || mode === 'plan disabled') {
      snapshot = { ...connected, planUsage: mode === 'quota lost' ? 'limit-reached' : 'disabled' };
      await show();
      await checkDisabledEdit();
      return;
    }
    await press('Send message');
    const sent = operations[1];
    assert.ok(sent?.operation === 'enqueue');
    snapshot = { state: 'unavailable', code, message, account: { state: 'unavailable', code, message } };
    await show();
    const sending = sends.mock.results[0];
    assert.ok(sending?.type === 'return');
    await act(async () => {
      gate.resolve();
      await sending.value;
    });
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
    assert.ok(button?.form);
    assert.equal(button.disabled, true);
    await act(async () => { button.form?.requestSubmit(); });
    assert.equal(sends.mock.calls.length, 1);
    if (mode === 'edited back') {
      await edit('Another prompt');
      await edit('Check totals');
      assert.equal(button.disabled, false);
    }
    snapshot = connected;
    await show();
    assert.equal(host.querySelector('textarea')?.value, mode === 'edited back' ? 'Check totals' : 'Separate draft');
    assert.equal(draft.read().text, 'Separate draft');
    assert.deepEqual(operations.map(operation => operation.operation), ['remove', 'enqueue']);
    assert.deepEqual(repository.queueView(chatId, now())?.items, [{ messageId: sent.request.messageId, message: 'Check totals', attachments: [] }]);
    assert.deepEqual(repository.conversation(chatId, now())?.messages, []);
  } finally {
    gate.resolve();
    await act(async () => root?.unmount());
    root = undefined;
    lifetime.abort();
    server.close();
  }
});
