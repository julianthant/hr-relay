// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import type { ComposerDraft } from '../../../../src/dashboard/surfaces/shell/composer-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import { QueueCard } from '../../../../src/dashboard/surfaces/shell/assistant-thread.js';
import type { AssistantTurnQueue } from '../../../../src/models/dashboard/assistant.js';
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

function memoryDraft(initial: ComposerDraft) {
  let held = initial;
  return {
    read: () => held,
    retain(next: ComposerDraft) { held = next; },
  };
}

async function mountQueue(historyNotice?: string) {
  const editQueued = vi.fn(async (_messageId: string, _message: string) => {});
  const removeQueued = vi.fn(async (_messageId: string) => {});
  const enqueue = vi.fn(async (_message: string) => {});
  const draft = memoryDraft({ text: 'Not sent yet', files: [] });
  function Harness({ items }: { items: AssistantTurnQueue['items'] }) {
    const served = useAssistantController(client, 'profile', { shellMounted: false });
    return createElement(AssistantPanel, { conversationPort, draft, history: { notice: historyNotice }, served: {
      ...served, canCompose: true, onAction() {},
      state: { ...served.state, messages: [{ id: 'active', role: 'operator', text: 'What changed today?' }], turnQueue: { revision: 1, activeId: 'active', items } },
      queue: { displayedRevision: () => 1, enqueue, editQueued, removeQueued, stopTurn: async () => {} },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  const show = (items: AssistantTurnQueue['items']) => act(async () => {
    mounted.render(createElement(TooltipProvider, null, createElement(Harness, { items })));
  });
  await show([FIRST, SECOND]);
  const press = (label: string, index = 0) => act(async () => {
    const button = host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)[index];
    assert.ok(button, `${label} button ${index}`);
    button.click();
  });
  const type = (text: string) => act(async () => {
    const textarea = host.querySelector('textarea');
    assert.ok(textarea);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const rows = () => [...host.querySelectorAll('[data-assistant-queued] li')].map(row => row.textContent);
  return { host, show, press, type, rows, editQueued, removeQueued, enqueue, box: () => host.querySelector('textarea') };
}

it('lists queued messages in sending order between the notice and the composer, without files', async () => {
  const panel = await mountQueue('Message not sent.');
  assert.deepEqual(panel.rows(), [FIRST.message, SECOND.message]);
  const card = panel.host.querySelector('[data-assistant-queued]');
  const notice = panel.host.querySelector('.hub-chat-notice');
  const box = panel.box();
  assert.ok(card && notice && box);
  assert.equal(notice.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(card.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING);
  assert.doesNotMatch(panel.host.querySelector('[role="log"]')?.textContent ?? '', /open requests/u);
  assert.doesNotMatch(panel.host.textContent ?? '', /requests\.pdf/u);
});

it('saves an edited message in its place and brings the unsent draft back', async () => {
  const panel = await mountQueue();
  await panel.press('Edit', 1);
  assert.equal(panel.box()?.value, SECOND.message);
  assert.deepEqual(panel.rows(), [FIRST.message]);
  assert.match(panel.host.textContent ?? '', /requests\.pdf/u);
  await panel.type('Read this file first.');
  await panel.press('Save message');
  assert.deepEqual(panel.editQueued.mock.calls, [[SECOND.messageId, 'Read this file first.']]);
  assert.equal(panel.box()?.value, 'Not sent yet');
  assert.equal(document.activeElement, panel.box());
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

it('sends changed text as a new message when the original was sent during the edit', async () => {
  const panel = await mountQueue();
  await panel.press('Edit');
  await panel.type('Show me the closed requests.');
  await panel.show([SECOND]);
  assert.equal(panel.box()?.value, 'Show me the closed requests.');
  await panel.press('Save message');
  assert.equal(panel.editQueued.mock.calls.length, 0);
  assert.equal(panel.enqueue.mock.calls[0]?.[0], 'Show me the closed requests.');
});

it('closes an unchanged edit when the original is sent', async () => {
  const panel = await mountQueue();
  await panel.press('Edit');
  await panel.show([SECOND]);
  assert.equal(panel.box()?.value, 'Not sent yet');
});

it('removes one message and returns to the composer', async () => {
  const panel = await mountQueue();
  await panel.press('Remove', 1);
  assert.deepEqual(panel.removeQueued.mock.calls, [[SECOND.messageId]]);
  assert.equal(document.activeElement, panel.box());
});

it.each([{ steer: false, names: ['Edit', 'Remove'] }, { steer: true, names: ['Edit', 'Steer', 'Remove'] }])('offers Steer only with a function for it: $steer', async ({ steer, names }) => {
  const onSteer = vi.fn();
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => mounted.render(createElement(QueueCard, { items: [FIRST], disabled: false, onEdit() {}, onRemove() {}, ...(steer ? { onSteer } : {}) })));
  assert.deepEqual([...host.querySelectorAll('button')].map(button => button.getAttribute('aria-label')), names);
  host.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')?.click();
  assert.equal(onSteer.mock.calls.length, steer ? 1 : 0);
});
