// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { createAssistantController, useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { AssistantTurnDeliveryUnknown } from '../../../../src/dashboard/surfaces/assistant/assistant-turn-queue-model.js';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import type { AssistantFile } from '../../../../src/dashboard/surfaces/shell/assistant-panel-model.js';
import { AssistantM1ConversationWireSchema, type AssistantStageResult, type AssistantTurnOperation } from '../../../../src/models/dashboard/assistant.js';
import { CatalogedError } from '../../../../src/models/failures/cataloged-error.js';
import { resultClient, type ScriptedReply } from '../../../support/helpers/dashboard/assistant-served-client.js';
import { MeasurementFreeResizeObserver } from '../../../support/helpers/settings-storage-doctor-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const ACTIVE = '5b7f1f0e-6a3c-4a55-9a0e-0c1f6f1f2a10';
const NOT_SENT = { tone: 'warning', title: 'Message not sent' };
const row = { messageId: '10000000-0000-4000-8000-000000000001', message: 'Earlier question', attachments: [] };
const adapter = createSpreadsheetWiringAdapter(createDashboardClient({ baseUrl: 'http://localhost', fetchImpl: () => { throw Error('Unused'); } }));
const client = resultClient({ async assistantRespond(): Promise<ScriptedReply> { throw new Error('unexpected direct send'); } });
const ready = (name: string): AssistantFile => ({ id: name, name, status: 'Attached', stage: { state: 'ready', source: new File(['%PDF-1.4'], name) } });
const staged = (name: string): AssistantStageResult => ({ state: 'staged',
  attachment: { id: crypto.randomUUID(), mediaType: 'application/pdf', name, byteLength: 8, expiresAt: '2099-01-01T00:00:00.000Z' } });
const stagedUpload = async (name: string) => staged(name);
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
  const chat = createHubAssistantSession('chat', adapter);
  const other = createHubAssistantSession('other', adapter);
  let authority = 'profile';
  chat.draft.retain({ text: 'Check these', files });
  const change = vi.fn(async (): Promise<void> => { throw new Error('unexpected queue change'); });
  function Harness({ away, shown }: { away: boolean; shown: boolean }) {
    const session = away ? other : chat;
    const { draft, conversationPort } = session;
    const served = useAssistantController(client, authority, { shellMounted: false, toast });
    return createElement(AssistantPanel, { conversationPort, draft, controls: { shown, onClose: () => render(away, false) },
      onAttachFile: file => file ? session.attach(file) : Promise.resolve(null), served: {
      ...served, canCompose: true, accountAvailable: true, onAction() {}, state: { ...served.state, turnQueue: { revision: 1, activeId, items: activeId ? [row] : [] } },
      stageAttachment: ({ name }) => {
        uploaded.push(name);
        return upload(name);
      },
      queue: { displayedRevision: () => 0, reconcile() {}, unresolved: () => undefined, enqueue: queued, editQueued: change, steerQueued: change, removeQueued: change, stopTurn },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  const render = (away: boolean, shown = true) => {
    host.hidden = !shown;
    mounted.render(createElement(TooltipProvider, null, createElement(Harness, { key: String(away), away, shown })));
  };
  const show = (away: boolean) => act(async () => { render(away); });
  await show(false);
  const button = (label: string) => {
    const found = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    assert.ok(found, label);
    return found;
  };
  const press = (label: string) => act(async () => { button(label).click(); });
  const changeAuthority = () => {
    authority = 'changed';
    return show(false);
  };
  return { host, button, press, toast, stopTurn, uploaded, queued, show, change, chat, render, changeAuthority };
}
function fileStatus(removeButton: HTMLButtonElement) {
  return removeButton.closest('.hub-file')?.querySelector('[role="status"]')?.textContent;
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
  const survivor = staged('a.pdf');
  assert.ok(survivor.state === 'staged');
  const panel = await mountPanel(async name => name === 'a.pdf' && !refuse ? survivor : staged(name), async () => {
    if (!refuse) return;
    refuse = false;
    disappear();
    throw expired;
  }, active, [first, second]);
  expect(read).not.toHaveBeenCalled();
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.toast.mock.calls).toEqual([[NOT_SENT]]));
  expect(panel.uploaded).toEqual(expire ? ['a.pdf', 'b.pdf'] : []);
  expect(panel.queued.mock.calls.map(([, , ids, context]) => [ids.length, context?.attachmentsLeftOut])).toEqual(expire ? [[2, undefined]] : []);
  expect(panel.host.querySelector('.hub-transcript [role="alert"]')).toBeNull();
  expect(panel.host.querySelector('.hub-chat-notice')).toBeNull();
  expect(panel.host.querySelector('textarea')?.value).toBe('Check these');
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(2);
  expect(fileStatus(panel.button('Remove attachment b.pdf'))).toBe('File not found');
  await type(panel.host, 'Check again');
  expect(panel.button('Send message').disabled).toBe(true);
  await panel.press('Remove attachment b.pdf');
  expect(panel.button('Send message').disabled).toBe(false);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(expire ? 2 : 1));
  const last = panel.queued.mock.calls.at(-1);
  expect(last?.[0]).toBe('Check again');
  expect(last?.[2]).toHaveLength(1);
  expect(last?.[2]).toEqual([survivor.attachment.id]);
  expect(last?.[3]?.attachmentsLeftOut).toBeUndefined();
  expect(panel.host.querySelector('.hub-file')).toBeNull();
  expect(panel.host.querySelector('textarea')?.value).toBe('');
});
it('checks the original file again on Send even when an earlier Send staged a copy', async () => {
  const first = ready('a.pdf');
  assert.ok(first.stage?.state === 'ready');
  const read = vi.spyOn(first.stage.source, 'arrayBuffer');
  const panel = await mountPanel(async name => name === 'b.pdf'
    ? { state: 'refused', code: 'ASSISTANT_ATTACHMENT_INVALID' } : staged(name), async () => undefined, null, [first, ready('b.pdf')]);
  expect(read).not.toHaveBeenCalled();
  await panel.press('Send message');
  expect(panel.uploaded).toEqual(['a.pdf', 'b.pdf']);
  expect(panel.queued).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  read.mockRejectedValue(new DOMException('Unavailable', 'NotFoundError'));
  await panel.press('Remove attachment b.pdf');
  expect(read).toHaveBeenCalledTimes(1);
  expect(fileStatus(panel.button('Remove attachment a.pdf'))).not.toBe('File not found');
  panel.toast.mockClear();
  await panel.press('Send message');
  expect(read).toHaveBeenCalledTimes(2);
  expect(panel.uploaded).toEqual(['a.pdf', 'b.pdf']);
  expect(panel.queued).not.toHaveBeenCalled();
  expect(panel.host.querySelector('textarea')?.value).toBe('Check these');
  expect([...panel.host.querySelectorAll('.hub-file [role="status"]')].map(line => line.textContent)).toEqual(['File not found']);
  expect(panel.toast.mock.calls).toEqual([[NOT_SENT]]);
  expect(panel.button('Send message').disabled).toBe(true);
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
it.each(['Steer', 'Remove', 'Edit', 'switch chats', 'fail while away'])('keeps a missing attachment through %s', async action => {
  const file = ready('report.pdf');
  assert.ok(file.stage?.state === 'ready');
  const read = Promise.withResolvers<ArrayBuffer>();
  vi.spyOn(file.stage.source, 'arrayBuffer').mockReturnValue(read.promise);
  const panel = await mountPanel(stagedUpload, async () => undefined, ACTIVE, [file]);
  await panel.press('Send message');
  const late = action === 'fail while away';
  if (late) await panel.show(true);
  await act(async () => { read.reject(new DOMException('Unavailable', 'NotFoundError')); });
  expect(panel.toast.mock.calls).toEqual([[late ? { ...NOT_SENT, title: 'Message not sent, open the chat to retry' } : NOT_SENT]]);
  if (late || action === 'switch chats') {
    if (!late) await panel.show(true);
    expect(panel.host.querySelector('.hub-file')).toBeNull();
    expect(panel.host.querySelector('textarea')?.value).toBe('');
    await panel.show(false);
  } else {
    panel.change.mockResolvedValueOnce(undefined);
    await panel.press(action);
    if (action === 'Edit') {
      await type(panel.host, 'Edited question');
      await panel.press('Save message');
    }
    expect(panel.change).toHaveBeenCalledTimes(1);
  }
  expect(fileStatus(panel.button('Remove attachment report.pdf'))).toBe('File not found');
  expect(panel.button('Send message').disabled).toBe(true);
  expect(panel.host.querySelector('textarea')?.value).toBe('Check these');
  expect(panel.queued).not.toHaveBeenCalled();
  await panel.press('Remove attachment report.pdf');
  expect(panel.button('Send message').disabled).toBe(false);
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  expect(panel.queued.mock.calls[0]?.[0]).toBe('Check these');
  expect(panel.queued.mock.calls[0]?.[3]?.attachmentsLeftOut).toBeUndefined();
  expect(panel.host.querySelector('textarea')?.value).toBe('');
});
async function pick(host: HTMLElement, name: string, source = new File(['sample'], name)) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(input);
  Object.defineProperty(input, 'files', { configurable: true, value: [source] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
}
it('ignores a late missing file after a same-name replacement', async () => {
  const file = ready('report.pdf');
  assert.ok(file.stage?.state === 'ready');
  const read = Promise.withResolvers<ArrayBuffer>();
  vi.spyOn(file.stage.source, 'arrayBuffer').mockReturnValue(read.promise);
  const panel = await mountPanel(stagedUpload, async () => undefined, null, [file]);
  await panel.press('Send message');
  await panel.show(true);
  await panel.show(false);
  await panel.press('Remove attachment report.pdf');
  await pick(panel.host, 'report.pdf');
  await act(async () => { read.reject(new DOMException('Unavailable', 'NotFoundError')); });
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(1);
  expect(panel.host.textContent).not.toContain('File not found');
  expect(panel.button('Send message').disabled).toBe(false);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(1));
  expect(panel.queued.mock.calls[0]?.[2]).toHaveLength(1);
});
it.each([false, true])('keeps a refused pick with yes across chats until sent or removed (remove %s)', async remove => {
  const panel = await mountPanel(stagedUpload, async () => undefined, null, []);
  await type(panel.host, 'yes');
  await pick(panel.host, 'sample.zip');
  await panel.show(true);
  expect(panel.host.querySelector('.hub-file')).toBeNull();
  await panel.show(false);
  expect(panel.host.querySelector('textarea')?.value).toBe('yes');
  expect(panel.host.querySelector('.hub-file [role="status"]')?.textContent).toBe('Type not supported');
  if (remove) await panel.press('Remove attachment sample.zip');
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  expect(panel.queued.mock.calls[0]?.[0]).toBe('yes');
  expect(panel.queued.mock.calls[0]?.[3]?.attachmentsLeftOut).toBe(remove ? undefined : true);
  await panel.show(true);
  await panel.show(false);
  expect(panel.host.querySelector('.hub-file')).toBeNull();
  expect(panel.host.querySelector('textarea')?.value).toBe('');
});
it.each(['first', 'queued', 'edited back'])('settles a held PDF read with a later refused ZIP (%s)', async mode => {
  const file = ready('report.pdf');
  assert.ok(file.stage?.state === 'ready');
  const read = Promise.withResolvers<ArrayBuffer>();
  vi.spyOn(file.stage.source, 'arrayBuffer').mockReturnValue(read.promise);
  const panel = await mountPanel(stagedUpload, async () => undefined, mode === 'queued' ? ACTIVE : null, [file]);
  await panel.press('Send message');
  await pick(panel.host, 'later.zip');
  expect(panel.queued).not.toHaveBeenCalled();
  if (mode === 'edited back') {
    await type(panel.host, 'Next question');
    await type(panel.host, 'Check these');
  }
  await act(async () => { read.resolve(new ArrayBuffer(8)); });
  expect(panel.host.querySelector('textarea')?.value).toBe(mode === 'edited back' ? 'Check these' : '');
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(1);
  expect(panel.button('Remove attachment later.zip').closest('.hub-file')?.textContent).toContain('Type not supported');
  if (mode === 'first') await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  expect(panel.queued.mock.calls[0]?.[3]?.attachmentsLeftOut).toBeUndefined();
});
it.each(['receipt', 'closed chat', 'reopened chat'])('clears only the submitted files and refusals on confirmation (%s)', async mode => {
  const gate = Promise.withResolvers<void>();
  const panel = await mountPanel(stagedUpload, () => gate.promise, null, [ready('report.pdf')]);
  await pick(panel.host, 'first.zip');
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(1));
  const context = panel.queued.mock.calls[0]?.[3];
  expect(context?.attachmentsLeftOut).toBe(true);
  if (mode === 'receipt') await act(async () => { gate.reject(new AssistantTurnDeliveryUnknown()); });
  if (mode === 'reopened chat') {
    await panel.show(true);
    await panel.show(false);
  }
  await pick(panel.host, 'later.zip');
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(3);
  if (mode === 'closed chat') await panel.show(true);
  await act(async () => {
    if (mode === 'receipt') context?.onReceived?.();
    else gate.resolve();
  });
  if (mode === 'closed chat') await panel.show(false);
  expect(panel.host.querySelector('textarea')?.value).toBe('');
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(1);
  expect(panel.button('Remove attachment later.zip').closest('.hub-file')?.textContent).toContain('Type not supported');
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
});
async function sendHeldSpreadsheet(enqueue?: Enqueue) {
  const gate = Promise.withResolvers<void>();
  const panel = await mountPanel(stagedUpload, enqueue ?? (() => gate.promise), null,
    [{ id: 'roster', name: 'Roster.csv', status: 'Updated', stage: { state: 'spreadsheet' } }]);
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  const spreadsheets = () => [...panel.host.querySelectorAll('[aria-label="Spreadsheets"] .hub-file-name')].map(name => name.textContent);
  expect(spreadsheets()).toEqual([]);
  panel.chat.rename('Roster check');
  return { panel, gate, spreadsheets, title: () => panel.host.querySelector('.hub-chat-title')?.textContent };
}
it('keeps the sent spreadsheet and the new title when the chat switches as the send settles', async () => {
  const { panel, gate, spreadsheets, title } = await sendHeldSpreadsheet();
  const switched = Promise.withResolvers<void>();
  const unsubscribe = panel.chat.draft.subscribe(() => {
    panel.render(true);
    switched.resolve();
  });
  await act(async () => {
    gate.resolve();
    await switched.promise;
  });
  unsubscribe();
  expect(spreadsheets()).toEqual([]);
  expect(title()).toBe('New chat');
  await panel.show(false);
  expect(spreadsheets()).toEqual(['Roster.csv']);
  expect(title()).toBe('Roster check');
});
it.each([
  { change: 'redraws', away: false, kept: ['Roster.csv'] },
  { change: 'closes', away: true, kept: [] },
])('keeps a sent spreadsheet only in a chat that is open when the send settles (chat $change first)', async ({ away, kept }) => {
  const { panel, gate, spreadsheets, title } = await sendHeldSpreadsheet();
  await panel.show(away);
  await act(async () => { gate.resolve(); });
  await panel.show(true);
  expect(spreadsheets()).toEqual([]);
  await panel.show(false);
  expect(spreadsheets()).toEqual(kept);
  expect(title()).toBe('Roster check');
  expect(panel.toast).not.toHaveBeenCalled();
});
it.each(['closed', 'reopened'])('settles the draft without retaining files after Close on a mounted panel (%s)', async mode => {
  const { panel, gate, spreadsheets } = await sendHeldSpreadsheet();
  const composer = panel.host.querySelector('textarea');
  assert.ok(composer);
  await panel.press('Close assistant');
  assert.ok(panel.host.hidden);
  assert.ok(panel.host.querySelector('textarea') === composer);
  if (mode === 'reopened') await panel.show(false);
  await act(async () => { gate.resolve(); });
  if (mode === 'closed') await panel.show(false);
  assert.ok(panel.host.querySelector('textarea') === composer);
  expect(panel.chat.draft.read()).toEqual({ text: '', files: [] });
  expect(panel.chat.conversationPort.initial().files).toEqual([]);
  expect(spreadsheets()).toEqual([]);
  expect(panel.toast).not.toHaveBeenCalled();
});
it.each(['open', 'changed authority', 'closed', 'mounted close', 'mounted reopen'])('retains only a matching late receipt in the original chat (%s)', async mode => {
  const id = crypto.randomUUID();
  let messageId: string | undefined;
  const write = vi.fn(async (operation: AssistantTurnOperation) => {
    assert.ok(operation.operation === 'enqueue');
    messageId = operation.request.messageId;
    throw new Error('Lost response');
  });
  let receipt: string | undefined;
  const controller = createAssistantController({ ...client, assistantChangeTurn: write, async assistantConversation() {
    if (!receipt) throw new Error('Read unavailable');
    return AssistantM1ConversationWireSchema.parse({ id, title: 'Roster check', revision: 2, draft: '', composer: '',
      importTotal: 0, importNotice: null, sessions: [], messages: [], turnQueue: { revision: 2, activeId: null,
        items: [{ ...row, message: 'Check these', messageId: receipt }] } });
  } }, { authority: 'profile' }, {
    conversationId: id, revision: () => 1, read: () => ({ draft: '', messages: [], sequence: 0, turn: { state: 'idle' },
      turnQueue: { revision: 1, activeId: null, items: [] } }), observe: () => true,
    retain: vi.fn(), receipt: vi.fn(), local: vi.fn(), refresh: vi.fn(), outcome: vi.fn(), unsaved: vi.fn(),
  });
  const { panel, spreadsheets, title } = await sendHeldSpreadsheet((...args) => controller.enqueue(...args));
  const refresh = () => act(async () => { await controller.refreshQueue(new AbortController().signal); });
  assert.ok(messageId);
  expect(controller.unresolved()?.operation.request.messageId).toBe(messageId);
  expect(panel.host.textContent).toContain('It is unclear whether this finished');
  receipt = row.messageId;
  await refresh();
  expect(panel.chat.draft.read().files).toHaveLength(1);
  expect(spreadsheets()).toEqual([]);
  if (mode === 'changed authority') await panel.changeAuthority();
  if (mode === 'closed') await panel.show(true);
  const replay = controller.unresolved()?.onReceived;
  assert.ok(replay);
  const mounted = mode === 'mounted close' || mode === 'mounted reopen';
  const next = { text: 'Next question', files: [ready('later.pdf')] };
  if (mounted) {
    const composer = panel.host.querySelector('textarea');
    await panel.press('Close assistant');
    assert.ok(panel.host.hidden);
    if (mode === 'mounted reopen') await panel.show(false);
    assert.ok(composer && panel.host.querySelector('textarea') === composer);
    await act(async () => { panel.chat.draft.retain({ text: next.text, files: [...panel.chat.draft.read().files, ...next.files] }); });
  }
  receipt = messageId;
  await refresh();
  await refresh();
  expect(write).toHaveBeenCalledTimes(1);
  if (mode === 'mounted close') await panel.show(false);
  if (mounted) {
    expect(panel.chat.draft.read()).toEqual(next);
    expect(panel.chat.conversationPort.initial().files).toEqual([]);
    await act(async () => { replay(); });
    expect(panel.chat.draft.read()).toEqual(next);
    expect(panel.chat.conversationPort.initial().files).toEqual([]);
  } else expect(panel.chat.draft.read().files).toEqual([]);
  expect(panel.host.textContent).not.toContain('It is unclear whether this finished');
  const kept = mode === 'open' ? ['Roster.csv'] : [];
  expect(spreadsheets()).toEqual(kept);
  await panel.show(true);
  expect(spreadsheets()).toEqual([]);
  expect(title()).toBe('New chat');
  await panel.show(false);
  expect(spreadsheets()).toEqual(kept);
  expect(title()).toBe('Roster check');
});
it('leaves the file in the draft when a change of authority stops dispatch', async () => {
  const { release, upload } = heldUpload();
  const panel = await mountPanel(upload, async () => undefined, null, [ready('report.pdf')]);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.uploaded).toEqual(['report.pdf']));
  await panel.changeAuthority();
  await release();
  expect(panel.queued).not.toHaveBeenCalled();
  expect(panel.chat.draft.read().files).toHaveLength(1);
  expect(panel.chat.conversationPort.initial().files).toEqual([]);
  await panel.show(true);
  await panel.show(false);
  expect(panel.host.querySelector('textarea')?.value).toBe('Check these');
  assert.ok(panel.button('Remove attachment report.pdf'));
});
it('keeps a later file reading across confirmation and a chat switch', async () => {
  const gate = Promise.withResolvers<void>();
  const panel = await mountPanel(stagedUpload, () => gate.promise, null, []);
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  const read = Promise.withResolvers<ArrayBuffer>();
  const source = new File(['sample'], 'later.pdf');
  vi.spyOn(source, 'arrayBuffer').mockReturnValue(read.promise);
  await pick(panel.host, source.name, source);
  await panel.show(true);
  await act(async () => { gate.resolve(); });
  await panel.show(false);
  expect(panel.host.querySelector('textarea')?.value).toBe('');
  expect(panel.host.querySelector('.hub-file[aria-busy="true"]')?.textContent).toContain(source.name);
  await type(panel.host, 'Next question');
  expect(panel.button('Send message').disabled).toBe(true);
  await act(async () => { read.reject(new Error('Preview unavailable')); });
  expect(panel.button('Remove attachment later.pdf').disabled).toBe(false);
  expect(panel.button('Send message').disabled).toBe(false);
  expect(panel.queued).toHaveBeenCalledTimes(1);
});
