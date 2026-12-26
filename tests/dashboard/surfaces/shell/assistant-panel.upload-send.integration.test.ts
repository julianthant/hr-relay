// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { AssistantTurnDeliveryUnknown } from '../../../../src/dashboard/surfaces/assistant/assistant-turn-queue-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import type { AssistantFile } from '../../../../src/dashboard/surfaces/shell/assistant-panel-model.js';
import type { AssistantStageResult } from '../../../../src/models/dashboard/assistant.js';
import { CatalogedError } from '../../../../src/models/failures/cataloged-error.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const ACTIVE = '5b7f1f0e-6a3c-4a55-9a0e-0c1f6f1f2a10';
const NOT_SENT = { tone: 'warning', title: 'Message not sent' };
const conversationPort = { initial: () => ({ id: 'chat', title: 'New chat', files: [] }) };
const client = resultClient({ async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); } });
const unexpected = async () => { throw new Error('unexpected queue change'); };
const ready = (name: string): AssistantFile => ({ id: name, name, status: 'Attached', stage: { state: 'ready', source: new File(['%PDF-1.4'], name) } });
const staged = (name: string): AssistantStageResult => ({ state: 'staged',
  attachment: { id: crypto.randomUUID(), mediaType: 'application/pdf', name, byteLength: 8, expiresAt: '2099-01-01T00:00:00.000Z' } });
let root: Root | undefined;

beforeEach(() => { vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver); });
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

type Enqueue = NonNullable<ReturnType<typeof useAssistantController>['queue']>['enqueue'];

async function mountPanel(upload: (name: string) => Promise<AssistantStageResult>, enqueue: Enqueue, activeId: string | null = null,
  files: readonly AssistantFile[] = [ready('a.pdf'), ready('b.pdf')]) {
  const toast = vi.fn(() => 'toast');
  const stopTurn = vi.fn(async () => undefined);
  const uploaded: string[] = [];
  const queued = vi.fn<Enqueue>(enqueue);
  const draft = { read: () => ({ text: 'Check these', files }), retain() {} };
  function Harness() {
    const served = useAssistantController(client, 'profile', { shellMounted: false, toast });
    return createElement(AssistantPanel, { conversationPort, draft, served: {
      ...served, canCompose: true, accountAvailable: true, onAction() {}, state: { ...served.state, turnQueue: { revision: 1, activeId, items: [] } },
      stageAttachment: ({ name }) => {
        uploaded.push(name);
        return upload(name);
      },
      queue: { displayedRevision: () => 0, unresolved: () => undefined, enqueue: queued, editQueued: unexpected, steerQueued: unexpected, removeQueued: unexpected, stopTurn },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => mounted.render(createElement(TooltipProvider, null, createElement(Harness))));
  const button = (label: string) => {
    const found = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    assert.ok(found, label);
    return found;
  };
  const press = (label: string) => act(async () => { button(label).click(); });
  return { host, button, press, toast, stopTurn, uploaded, queued };
}

const type = (host: HTMLElement, text: string) => act(async () => {
  const textarea = host.querySelector('textarea');
  assert.ok(textarea);
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, text);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
});

function heldUpload() {
  const gate = Promise.withResolvers<void>();
  return { release: () => act(async () => { gate.resolve(); }), upload: async (name: string) => {
    await gate.promise;
    return staged(name);
  } };
}

it('keeps every file in place while the message is being sent', async () => {
  const { release, upload } = heldUpload();
  const panel = await mountPanel(upload, async () => undefined);
  await panel.press('Send message');
  expect(panel.button('Remove attachment b.pdf').disabled).toBe(true);
  await panel.press('Remove attachment b.pdf');
  expect(panel.host.textContent).toContain('b.pdf');
  await release();
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(1));
  expect(panel.uploaded).toEqual(['a.pdf', 'b.pdf']);
});

it('says that the message was not sent when the chat closes during the upload', async () => {
  const { release, upload } = heldUpload();
  const panel = await mountPanel(upload, async () => undefined);
  await panel.press('Send message');
  await act(async () => root?.unmount());
  await release();
  await vi.waitFor(() => expect(panel.toast).toHaveBeenCalledTimes(1));
  expect(panel.toast).toHaveBeenCalledWith({ ...NOT_SENT, title: 'Message not sent, open the chat to retry' });
  expect(panel.queued).not.toHaveBeenCalled();
});

it('does not claim an unsent message when the chat closes after the message left', async () => {
  const gate = Promise.withResolvers<void>();
  const panel = await mountPanel(async name => staged(name), () => gate.promise);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(1));
  await act(async () => root?.unmount());
  await act(async () => { gate.reject(new Error('Delivery unknown')); });
  expect(panel.toast).not.toHaveBeenCalled();
});

const expired = new CatalogedError('ASSISTANT_ATTACHMENT_UNAVAILABLE', { disposition: 'refused', retryable: false, wireText: 'catalog' });

it('uploads expired copies again in the same Send', async () => {
  let refuse = true;
  const panel = await mountPanel(async name => staged(name), async () => {
    if (!refuse) return;
    refuse = false;
    throw expired;
  });
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(2));
  expect(panel.toast).not.toHaveBeenCalled();
  expect(panel.host.textContent).not.toContain('expired');
  expect(panel.uploaded).toEqual(['a.pdf', 'b.pdf', 'a.pdf', 'b.pdf']);
  expect(panel.host.querySelector('.hub-file')).toBeNull();
});

it('uploads expired copies again only once for one Send', async () => {
  let refusals = 2;
  const panel = await mountPanel(async name => staged(name), async () => {
    if (refusals === 0) return;
    refusals--;
    throw expired;
  });
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.toast.mock.calls).toEqual([[NOT_SENT]]));
  expect(panel.host.querySelector('.hub-chat-notice')).toBeNull();
  expect(panel.host.querySelector('textarea')?.value).toBe('Check these');
  expect(panel.queued).toHaveBeenCalledTimes(2);
  expect(panel.uploaded).toHaveLength(4);
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(2);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(3));
  expect(panel.uploaded).toHaveLength(6);
  expect(panel.toast).toHaveBeenCalledTimes(1);
  expect(panel.host.textContent).not.toContain('expired');
  expect(panel.host.querySelector('.hub-file')).toBeNull();
});

it('keeps the queue revision of the check when expired copies upload again', async () => {
  const seen: (number | undefined)[] = [];
  const panel = await mountPanel(async name => staged(name), async (_message, _mode, _attachments, context) => {
    seen.push(context?.checked?.revision);
    if (seen.length > 1) return;
    assert.ok(context?.checked);
    context.checked.revision = 7;
    throw expired;
  });
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(2));
  expect(seen).toEqual([undefined, 7]);
});

it.each([
  { state: 'first', active: null, expire: false },
  { state: 'queued', active: ACTIVE, expire: false },
  { state: 'expired', active: null, expire: true },
])('keeps a $state message until the missing file is removed', async ({ active, expire }) => {
  const first = ready('a.pdf'), second = ready('b.pdf');
  assert.ok(second.stage?.state === 'ready');
  const read = vi.spyOn(second.stage.source, 'arrayBuffer');
  const disappear = () => read.mockRejectedValue(new DOMException('Unavailable', 'NotFoundError'));
  if (!expire) disappear();
  let refuse = expire;
  const panel = await mountPanel(async name => staged(name), async () => {
    if (!refuse) return;
    refuse = false;
    disappear();
    throw expired;
  }, active, [first, second]);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.toast.mock.calls).toEqual([[NOT_SENT]]));
  expect(panel.uploaded).toEqual(expire ? ['a.pdf', 'b.pdf', 'a.pdf'] : ['a.pdf']);
  expect(panel.queued.mock.calls.map(([, , ids, context]) => [ids.length, context?.attachmentsLeftOut])).toEqual(expire ? [[2, undefined]] : []);
  expect(panel.host.querySelector('.hub-transcript [role="alert"]')).toBeNull();
  expect(panel.host.querySelector('.hub-chat-notice')).toBeNull();
  expect(panel.host.querySelector('textarea')?.value).toBe('Check these');
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(2);
  expect(panel.button('Remove attachment b.pdf').closest('.hub-file')?.querySelector('[role="status"]')?.textContent).toBe('File not found');
  await type(panel.host, 'Check again');
  expect(panel.button('Send message').disabled).toBe(true);
  await panel.press('Remove attachment b.pdf');
  expect(panel.button('Send message').disabled).toBe(false);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(expire ? 2 : 1));
  const last = panel.queued.mock.calls.at(-1);
  expect(last?.[0]).toBe('Check again');
  expect(last?.[2]).toHaveLength(1);
  expect(last?.[3]?.attachmentsLeftOut).toBeUndefined();
  expect(panel.host.querySelector('.hub-file')).toBeNull();
  expect(panel.host.querySelector('textarea')?.value).toBe('');
});

it('does not send again when the delivery is unknown', async () => {
  const panel = await mountPanel(async name => staged(name), async () => { throw new AssistantTurnDeliveryUnknown(); });
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.host.textContent).toContain('It is unclear whether this finished'));
  expect(panel.host.querySelector('.hub-chat-notice')?.textContent).toContain('It is unclear whether this finished');
  expect(panel.toast).not.toHaveBeenCalled();
  expect(panel.queued).toHaveBeenCalledTimes(1);
  expect(panel.uploaded).toHaveLength(2);
});

it('says that the message was not sent when the chat closes while expired copies upload again', async () => {
  const gate = Promise.withResolvers<void>();
  let uploads = 0;
  const panel = await mountPanel(async name => {
    uploads++;
    if (uploads > 2) await gate.promise;
    return staged(name);
  }, async () => { throw expired; });
  await panel.press('Send message');
  await vi.waitFor(() => expect(uploads).toBe(3));
  await act(async () => root?.unmount());
  await act(async () => { gate.resolve(); });
  await vi.waitFor(() => expect(panel.toast).toHaveBeenCalledWith({ ...NOT_SENT, title: 'Message not sent, open the chat to retry' }));
  expect(panel.queued).toHaveBeenCalledTimes(1);
});

it('keeps new text and the files when a message surely did not reach Relay', async () => {
  const gate = Promise.withResolvers<void>();
  const panel = await mountPanel(async name => staged(name), () => gate.promise);
  await panel.press('Send message');
  await type(panel.host, 'Check these today');
  await act(async () => { gate.reject(new CatalogedError('ASSISTANT_CONVERSATION_STALE', { disposition: 'refused', retryable: false, wireText: 'catalog' })); });
  expect(panel.toast.mock.calls).toEqual([[NOT_SENT]]);
  expect(panel.host.querySelector('textarea')?.value).toBe('Check these today');
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(2);
});

it('says on the tile which file stopped the message', async () => {
  const panel = await mountPanel(async name => name === 'b.pdf' ? { state: 'refused', code: 'ASSISTANT_ATTACHMENT_INVALID' } : staged(name), async () => undefined);
  await panel.press('Send message');
  expect(panel.toast).toHaveBeenCalledWith(NOT_SENT);
  expect([...panel.host.querySelectorAll('.hub-file [role="status"]')].map(line => line.textContent)).toEqual(['Damaged file']);
  expect(panel.host.querySelector('[aria-label="Retry b.pdf"]')).toBeNull();
  expect(panel.queued).not.toHaveBeenCalled();
});

it('stops a running reply while files upload', async () => {
  const { release, upload } = heldUpload();
  const panel = await mountPanel(upload, async () => undefined, ACTIVE);
  await panel.press('Send message');
  await type(panel.host, '');
  await panel.press('Stop reply');
  expect(panel.stopTurn).toHaveBeenCalledWith(ACTIVE);
  expect(panel.queued).not.toHaveBeenCalled();
  await release();
});

it('says that a reply is stopping until it ends, and takes that back when Stop fails', async () => {
  const gate = Promise.withResolvers<undefined>();
  const panel = await mountPanel(async name => staged(name), async () => undefined, ACTIVE, []);
  const line = () => panel.host.querySelector('.hub-typing')?.textContent;
  await type(panel.host, '');
  expect(line()).toBe('Preparing a reply…');
  panel.stopTurn.mockReturnValueOnce(gate.promise);
  await panel.press('Stop reply');
  expect(line()).toBe('Stopping…');
  await act(async () => { gate.reject(new AssistantTurnDeliveryUnknown()); });
  expect(line()).toBe('Preparing a reply…');
  await panel.press('Stop reply');
  expect(line()).toBe('Stopping…');
});
