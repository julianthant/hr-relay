// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { AssistantTurnDeliveryUnknown } from '../../../../src/dashboard/surfaces/assistant/assistant-turn-queue-model.js';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import type { AssistantFile } from '../../../../src/dashboard/surfaces/shell/assistant-panel-model.js';
import type { AssistantStageResult } from '../../../../src/models/dashboard/assistant.js';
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
let root: Root | undefined;
beforeEach(() => { vi.stubGlobal('ResizeObserver', MeasurementFreeResizeObserver); });
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
type Enqueue = NonNullable<ReturnType<typeof useAssistantController>['queue']>['enqueue'];
async function mountPanel(upload: (name: string) => Promise<AssistantStageResult>, enqueue: Enqueue | undefined, activeId: string | null = null,
  files: readonly AssistantFile[] = [ready('a.pdf'), ready('b.pdf')]) {
  const toast = vi.fn(() => 'toast'), refreshed = vi.fn(() => 'toast');
  const stopTurn = vi.fn(async () => undefined);
  const uploaded: string[] = [];
  const queued = vi.fn<Enqueue>(enqueue);
  const reply = Promise.withResolvers<ScriptedReply>();
  const respond = vi.fn(() => reply.promise);
  const direct = resultClient({ assistantRespond: respond });
  const replacement = createHubAssistantSession('chat', adapter);
  const chat = createHubAssistantSession('chat', adapter);
  const other = createHubAssistantSession('other', adapter);
  const retained = vi.spyOn(chat.conversationPort, 'retain');
  chat.draft.retain({ text: 'Check these', files });
  const change = vi.fn(async (): Promise<void> => { throw new Error('unexpected queue change'); });
  function Harness({ away, mode }: { away: boolean; mode: string }) {
    const session = away ? other : mode === 'replace' ? replacement : chat;
    const { draft, conversationPort } = session;
    const served = useAssistantController(enqueue ? client : direct, mode === 'retire' ? 'next' : 'profile', { shellMounted: false, toast: mode === 'refresh' ? refreshed : toast });
    return createElement(AssistantPanel, { controls: { shown: mode !== 'hidden' }, conversationPort, draft,
      onAttachFile: file => file ? session.attach(file) : Promise.resolve(null), served: {
      ...served, canCompose: true, accountAvailable: true, onAction: mode === 'suppress' || enqueue ? () => undefined : served.onAction,
      state: { ...served.state, turnQueue: { revision: 1, activeId, items: activeId ? [row] : [] } },
      stageAttachment: ({ name }) => {
        uploaded.push(name);
        return upload(name);
      },
      queue: !enqueue ? undefined : { displayedRevision: () => 0, unresolved: () => undefined, enqueue: queued, editQueued: change, steerQueued: change, removeQueued: change, stopTurn },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  const show = (away: boolean, mode = 'open') => act(async () => {
    mounted.render(createElement(TooltipProvider, null, createElement(Harness, { key: String(away), away, mode })));
  });
  await show(false);
  const button = (label: string) => {
    const found = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    assert.ok(found, label);
    return found;
  };
  const press = (label: string) => act(async () => { button(label).click(); });
  return { host, button, press, toast, stopTurn, uploaded, queued, show, change, chat, other, retained, replacement, reply, respond };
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
it('retains sent files once across chat switches without undoing a rename during upload', async () => {
  const { release, upload } = heldUpload();
  const panel = await mountPanel(upload, async () => undefined);
  expect(panel.retained).not.toHaveBeenCalled();
  await panel.press('Send message');
  panel.chat.rename('Review files');
  await release();
  await vi.waitFor(() => expect(panel.retained).toHaveBeenCalledTimes(1));
  await panel.show(true);
  expect(panel.other.conversationPort.initial().files).toEqual([]);
  await panel.show(false);
  const saved = panel.chat.conversationPort.initial();
  expect(saved.title).toBe('Review files');
  expect(saved.files.map(file => file.name)).toEqual(['a.pdf', 'b.pdf']);
  expect(panel.retained).toHaveBeenCalledTimes(1);
  expect(panel.uploaded).toEqual(['a.pdf', 'b.pdf']);
  expect(panel.queued).toHaveBeenCalledTimes(1);
});
it('defers a live reply title until shown and respects an explicit New chat rename', async () => {
  const titles: string[] = [], chat = createHubAssistantSession('chat', adapter, { onTitle: title => titles.push(title) }), onAutomaticTitle = chat.autoTitle.bind(chat);
  const reply = Promise.withResolvers<ScriptedReply>(), direct = resultClient({ assistantRespond: () => reply.promise });
  let served!: ReturnType<typeof useAssistantController>;
  function Harness({ shown }: { shown: boolean }) {
    served = useAssistantController(direct, 'profile', { shellMounted: false, panelOpen: shown, onAutomaticTitle });
    return createElement(AssistantPanel, { conversationPort: chat.conversationPort, controls: { shown, title: 'New chat' }, served });
  }
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const show = (shown: boolean) => act(async () => root?.render(createElement(TooltipProvider, null, createElement(Harness, { shown }))));
  await show(true);
  await act(async () => {
    served.onAction({ type: 'edit', value: 'Review files' });
    served.onAction({ type: 'send' });
  });
  await show(false);
  await act(async () => reply.resolve({ state: 'answered', text: 'Done' }));
  expect(titles).toEqual([]);
  await show(true);
  expect(titles).toEqual(['Review files']);
  await show(false);
  chat.rename('New chat');
  chat.autoTitle('Late suggestion');
  await show(true);
  expect(chat.conversationPort.initial().title).toBe('New chat');
  expect(titles).toEqual(['Review files']);
});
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
  expect(panel.retained).not.toHaveBeenCalled();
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
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.toast.mock.calls).toEqual([[NOT_SENT]]));
  expect(panel.uploaded).toEqual(expire ? ['a.pdf', 'b.pdf', 'a.pdf'] : ['a.pdf']);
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

async function stagedUpload(name: string) {
  return staged(name);
}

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

it.each(['receipt', 'closed chat', 'reopened chat', 'hidden'])('clears only the submitted files and refusals on confirmation (%s)', async mode => {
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
  if (mode === 'hidden') await panel.show(false, 'hidden');
  expect(panel.retained).not.toHaveBeenCalled();
  panel.chat.rename('Manual');
  await act(async () => {
    if (mode === 'receipt') context?.onReceived?.();
    else gate.resolve();
  });
  if (mode === 'closed chat' || mode === 'hidden') await panel.show(false);
  await act(async () => context?.onReceived?.());
  expect(panel.retained).toHaveBeenCalledTimes(1);
  expect(panel.chat.conversationPort.initial()).toMatchObject({ title: 'Manual', files: [{ name: 'report.pdf' }] });
  expect(panel.other.conversationPort.initial().files).toEqual([]);
  expect(panel.host.querySelector('textarea')?.value).toBe('');
  expect(panel.host.querySelectorAll('.hub-file')).toHaveLength(1);
  expect(panel.button('Remove attachment later.zip').closest('.hub-file')?.textContent).toContain('Type not supported');
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  await type(panel.host, 'Next question');
  await pick(panel.host, 'next.pdf');
  panel.queued.mockResolvedValueOnce(undefined);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.retained).toHaveBeenCalledTimes(2));
  expect(panel.queued).toHaveBeenCalledTimes(2);
  expect(panel.queued.mock.calls[1]?.[2]).toHaveLength(1);
  expect(panel.uploaded).toEqual(['report.pdf', 'next.pdf']);
  expect(panel.chat.conversationPort.initial().files.map(file => file.name)).toEqual(['report.pdf', 'next.pdf']);
});
it.each(['suppress', 'refuse', 'accept'])('retains direct attachments only after a receipt (%s)', async mode => {
  const panel = await mountPanel(stagedUpload, undefined, null, [ready('report.pdf')]);
  await panel.show(false, mode);
  await panel.press('Send message');
  expect(panel.respond).toHaveBeenCalledTimes(mode === 'suppress' ? 0 : 1);
  expect(panel.retained).not.toHaveBeenCalled();
  await act(async () => {
    panel.reply.resolve(mode === 'accept' ? { state: 'answered', text: 'Done' } : { state: 'no-reply', reason: 'ASSISTANT_UNAVAILABLE' });
  });
  expect(panel.retained).toHaveBeenCalledTimes(mode === 'accept' ? 1 : 0);
  expect(panel.chat.draft.read().files).toHaveLength(mode === 'accept' ? 0 : 1);
});

it.each(['refuse', 'refresh accept', 'refresh refuse', 'refresh text accept'])('reconciles a direct refusal or refreshed receipt (%s)', async mode => {
  const files = mode === 'refresh text accept' ? [] : [ready('report.pdf')];
  const panel = await mountPanel(stagedUpload, undefined, null, files);
  const accepted = mode.endsWith('accept');
  await panel.show(false, mode);
  await panel.press('Send message');
  if (mode.startsWith('refresh')) await panel.show(false, 'refresh');
  expect(panel.respond).toHaveBeenCalledTimes(1);
  expect(panel.retained).not.toHaveBeenCalled();
  await act(async () => {
    panel.reply.resolve(accepted ? { state: 'answered', text: 'Done' } : { state: 'no-reply', reason: 'ASSISTANT_UNAVAILABLE' });
  });
  expect(panel.retained).toHaveBeenCalledTimes(accepted ? files.length : 0);
  expect(panel.chat.draft.read().files).toHaveLength(accepted ? 0 : 1);
  if (mode.startsWith('refresh') && accepted) expect(panel.host.textContent).toContain('Done');
  if (mode === 'refresh text accept') expect(panel.button('Send message').disabled).toBe(false);
  if (mode.endsWith('refuse')) expect(panel.host.querySelectorAll('.hub-message.operator')).toHaveLength(0);
});

it.each(['replace', 'retire', 'remount'])('isolates a pending enqueue across a same-key change (%s)', async mode => {
  const gate = Promise.withResolvers<void>();
  const panel = await mountPanel(stagedUpload, () => gate.promise, null, [{ ...ready('old.pdf'), status: 'Updated' }]);
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  if (mode === 'remount') await panel.show(true);
  await panel.show(false, mode);
  await type(panel.host, 'Keep this draft');
  await act(async () => { gate.resolve(); });
  expect(panel.retained).toHaveBeenCalledTimes(mode === 'retire' ? 0 : 1);
  expect(panel.replacement.conversationPort.initial().files).toEqual([]);
  const list = panel.host.querySelector('[aria-label="Spreadsheets"]');
  if (mode === 'remount') expect(list?.textContent).toContain('old.pdf');
  else expect(list).toBeNull();
  expect(panel.host.querySelector('textarea')?.value).toBe('Keep this draft');
  if (mode === 'retire') expect(panel.chat.draft.read().files).toHaveLength(1);
});

it('appends a late receipt to the latest session files without replacing a newer draft', async () => {
  const panel = await mountPanel(stagedUpload, async () => { throw new AssistantTurnDeliveryUnknown(); }, null, [ready('report.pdf')]);
  await panel.press('Send message');
  const context = panel.queued.mock.calls[0]?.[3];
  assert.ok(context?.onReceived);
  await type(panel.host, 'Keep this draft');
  await pick(panel.host, 'next.pdf');
  const port = panel.chat.conversationPort;
  await act(async () => port.retain({ ...port.initial(), files: [ready('existing.pdf')] }));
  await act(async () => context.onReceived?.());
  expect(port.initial().files.map(file => file.name)).toEqual(['existing.pdf', 'report.pdf']);
  expect(panel.chat.draft.read().files.map(file => file.name)).toEqual(['next.pdf']);
  expect(panel.host.querySelector('textarea')?.value).toBe('Keep this draft');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  expect(panel.uploaded).toEqual(['report.pdf']);
});

it('does not transfer an earlier acknowledgement to the current submission', async () => {
  const panel = await mountPanel(stagedUpload, async () => {
    throw new CatalogedError('ASSISTANT_EARLIER_MESSAGE_RECEIVED', { disposition: 'refused', retryable: true, wireText: 'catalog' });
  });
  await panel.press('Send message');
  expect(panel.queued).toHaveBeenCalledTimes(1);
  expect(panel.retained).not.toHaveBeenCalled();
  expect(panel.chat.draft.read().files).toHaveLength(2);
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

it('does not stage bytes read after the sending authority was replaced', async () => {
  const file = ready('report.pdf');
  assert.ok(file.stage?.state === 'ready');
  const read = Promise.withResolvers<ArrayBuffer>();
  const bytes = vi.spyOn(file.stage.source, 'arrayBuffer').mockReturnValue(read.promise);
  const panel = await mountPanel(stagedUpload, async () => undefined, null, [file]);
  await panel.press('Send message');
  expect(bytes).toHaveBeenCalledOnce();
  await panel.show(false, 'retire');
  await act(async () => read.resolve(new ArrayBuffer(8)));
  expect(panel.uploaded).toEqual([]);
  expect(panel.queued).not.toHaveBeenCalled();
  expect(panel.chat.draft.read().files).toEqual([file]);
  expect(panel.retained).not.toHaveBeenCalled();
});
