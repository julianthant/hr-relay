// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { useAssistantController } from '../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js';
import { AssistantTurnDeliveryUnknown } from '../../../../src/dashboard/surfaces/assistant/assistant-turn-queue-model.js';
import { createDashboardClient } from '../../../../src/dashboard/client/index.js';
import { createSpreadsheetWiringAdapter } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { createHubAssistantSession } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { AssistantPanel } from '../../../../src/dashboard/surfaces/shell/assistant-panel.js';
import type { AssistantFile } from '../../../../src/dashboard/surfaces/shell/assistant-panel-model.js';
import { ChatGptAccountContext, type ChatGptAccountPort } from '../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js';
import type { AssistantAccessView } from '../../../../src/models/dashboard/chatgpt-account.js';
import type { AssistantStageResult } from '../../../../src/models/dashboard/assistant.js';
import { CatalogedError } from '../../../../src/models/failures/cataloged-error.js';
import { assistantConnectedAccount, assistantSavedKeyFixture } from '../../../support/fixtures/dashboard/assistant-connected-account.js';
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

async function mountPanel(upload: (name: string) => Promise<AssistantStageResult>, enqueue: Enqueue, activeId: string | null = null,
  { files = [ready('a.pdf'), ready('b.pdf')], account: servedAccount }: { files?: readonly AssistantFile[]; account?: ChatGptAccountPort } = {}) {
  const toast = vi.fn(() => 'toast');
  const stopTurn = vi.fn(async () => undefined);
  const uploaded: string[] = [];
  const queued = vi.fn<Enqueue>(enqueue);
  let choice: AssistantAccessView | undefined;
  const account = servedAccount ?? { ...assistantConnectedAccount, getAssistantAccess: () => choice };
  const selectApiKey = () => { choice = { mode: 'api-key', apiKeyAvailable: true }; };
  const chat = createHubAssistantSession('chat', adapter);
  const other = createHubAssistantSession('other', adapter);
  chat.draft.retain({ text: 'Check these', files });
  const change = vi.fn(async (): Promise<void> => { throw new Error('unexpected queue change'); });
  function Harness({ away, canCompose }: { away: boolean; canCompose: boolean }) {
    const session = away ? other : chat;
    const { draft, conversationPort } = session;
    const served = useAssistantController(client, 'profile', { shellMounted: false, toast });
    return createElement(AssistantPanel, { conversationPort, draft, onAttachFile: file => file ? session.attach(file) : Promise.resolve(null), served: {
      ...served, canCompose, accountAvailable: canCompose, onAction() {}, state: { ...served.state, turnQueue: { revision: 1, activeId, items: activeId ? [row] : [] } },
      stageAttachment: ({ name }) => {
        uploaded.push(name);
        return upload(name);
      },
      queue: { displayedRevision: () => 0, unresolved: () => undefined, enqueue: queued, editQueued: change, steerQueued: change, removeQueued: change, stopTurn },
    } });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const mounted = createRoot(host);
  root = mounted;
  const show = (away: boolean, canCompose = true) => act(async () =>
    mounted.render(createElement(ChatGptAccountContext.Provider, { value: account },
      createElement(TooltipProvider, null, createElement(Harness, { key: String(away), away, canCompose })))));
  await show(false);
  const button = (label: string) => {
    const found = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    assert.ok(found, label);
    return found;
  };
  const press = (label: string) => act(async () => { button(label).click(); });
  return { host, button, press, toast, stopTurn, uploaded, queued, show, change, selectApiKey };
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

it.each([false, true])('keeps a staged draft when account access ends before dispatch (repeat upload %s)', async retry => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let uploads = 0;
  const panel = await mountPanel(async name => {
    if (++uploads === (retry ? 2 : 1)) {
      entered.resolve();
      await release.promise;
    }
    return staged(name);
  }, async () => { if (retry && uploads === 1) throw expired; }, null, { files: [ready('report.pdf')] });
  try {
    await panel.press('Send message');
    await entered.promise;
    await panel.show(false, false);
    assert.equal(panel.queued.mock.calls.length, Number(retry));
    assert.equal(panel.button('Send message').disabled, true);
  } finally { await act(async () => { release.resolve(); }); }
  assert.equal(panel.queued.mock.calls.length, Number(retry));
  assert.equal(panel.host.querySelector('textarea')?.value, 'Check these');
  assert.ok(panel.button('Remove attachment report.pdf'));

  await panel.show(false);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(Number(retry) + 1));
});

it('holds the draft when the live provider changes during staging before the panel renders it', async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const panel = await mountPanel(async name => {
    entered.resolve();
    await release.promise;
    return staged(name);
  }, async () => undefined, null, { files: [ready('report.pdf')] });
  try {
    await panel.press('Send message');
    await entered.promise;
    assert.deepEqual(panel.uploaded, ['report.pdf']);
    panel.selectApiKey();
  } finally { await act(async () => { release.resolve(); }); }
  assert.equal(panel.queued.mock.calls.length, 0);
  assert.equal(panel.host.querySelector('textarea')?.value, 'Check these');
  assert.ok(panel.button('Remove attachment report.pdf'));

  await panel.show(false);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(1));
  assert.deepEqual(panel.uploaded, ['report.pdf']);
});

it.each([
  { change: 'provider', repeat: false }, { change: 'provider', repeat: true }, { change: 'saved key', repeat: false },
])('holds the second file after changing the $change during the first upload (repeat $repeat)', async ({ change, repeat }) => {
  const saved = change === 'saved key' ? await assistantSavedKeyFixture() : undefined;
  if (saved !== undefined) onTestFinished(() => saved.account.dispose());
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const beforeChange = repeat ? ['a.pdf', 'b.pdf', 'a.pdf'] : ['a.pdf'];
  let uploads = 0;
  const panel = await mountPanel(async name => {
    if (++uploads === beforeChange.length) {
      entered.resolve();
      await release.promise;
    }
    return staged(name);
  }, async () => { if (repeat && uploads === 2) throw expired; }, null, { ...(saved && { account: saved.account }) });
  try {
    await panel.press('Send message');
    await entered.promise;
    assert.deepEqual(panel.uploaded, beforeChange);
    if (saved === undefined) panel.selectApiKey();
    else {
      const access = saved.account.getAssistantAccess?.();
      assert.deepEqual(access, { mode: 'api-key', apiKeyAvailable: true });
      await act(async () => { await saved.replace(); });
      assert.equal(saved.account.getAssistantAccess?.(), access);
    }
  } finally { await act(async () => { release.resolve(); }); }
  assert.deepEqual(panel.uploaded, beforeChange);
  assert.equal(panel.queued.mock.calls.length, Number(repeat));
  assert.equal(panel.host.querySelector('textarea')?.value, 'Check these');
  assert.ok(panel.button('Remove attachment a.pdf'));
  assert.ok(panel.button('Remove attachment b.pdf'));

  await panel.show(false);
  await panel.press('Send message');
  await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(Number(repeat) + 1));
  assert.deepEqual(panel.uploaded, [...beforeChange, 'b.pdf']);
  assert.equal(panel.queued.mock.calls.at(-1)?.[2].length, 2);
});

it('settles a queue request already dispatched when account access ends', async () => {
  const settling = Promise.withResolvers<void>();
  const panel = await mountPanel(async name => staged(name), () => settling.promise, null, { files: [ready('report.pdf')] });
  try {
    await panel.press('Send message');
    await vi.waitFor(() => expect(panel.queued).toHaveBeenCalledTimes(1));
    await panel.show(false, false);
  } finally { await act(async () => { settling.resolve(); }); }
  assert.equal(panel.queued.mock.calls.length, 1);
  assert.equal(panel.host.querySelector('textarea')?.value, '');
});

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
  }, active, { files: [first, second] });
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
    ? { state: 'refused', code: 'ASSISTANT_ATTACHMENT_INVALID' } : staged(name), async () => undefined, null, { files: [first, ready('b.pdf')] });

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
  const panel = await mountPanel(async name => staged(name), async () => undefined, ACTIVE, { files: [] });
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
  const panel = await mountPanel(stagedUpload, async () => undefined, ACTIVE, { files: [file] });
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
  const panel = await mountPanel(stagedUpload, async () => undefined, null, { files: [file] });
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
  const panel = await mountPanel(stagedUpload, async () => undefined, null, { files: [] });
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
  const panel = await mountPanel(stagedUpload, async () => undefined, mode === 'queued' ? ACTIVE : null, { files: [file] });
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
  const panel = await mountPanel(stagedUpload, () => gate.promise, null, { files: [ready('report.pdf')] });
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

it('keeps a later file reading across confirmation and a chat switch', async () => {
  const gate = Promise.withResolvers<void>();
  const panel = await mountPanel(stagedUpload, () => gate.promise, null, { files: [] });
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
